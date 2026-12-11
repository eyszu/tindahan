// Small SMTP client plus a database outbox. An order and its emails are written
// in one transaction, so a mail server outage delays mail but never loses it.
import { connect as tcp } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

export const isEmail = (v) => typeof v === 'string' && v.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/.test(v)

const base64Lines = (text) => Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n')
const header = (text) => {
  const clean = String(text).replace(/[\r\n]+/g, ' ')
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?=`
}

export function buildMessage({ from, to, subject, body }) {
  return [
    `From: ${from}`, `To: ${to}`, `Subject: ${header(subject)}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1] ?? 'localhost'}>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64',
    '', base64Lines(body),
  ].join('\r\n')
}

function session(socket) {
  let buffer = ''
  let waiting = null
  const replies = []
  const failures = []
  const onData = (chunk) => {
    buffer += chunk
    let match
    while ((match = /^(?:\d{3}-.*\r\n)*(\d{3})(?: .*)?\r\n/.exec(buffer))) {
      buffer = buffer.slice(match[0].length)
      replies.push({ code: Number(match[1]), text: match[0].trim() })
    }
    waiting?.()
  }
  const onError = (error) => { failures.push(error ?? new Error('SMTP connection closed')); waiting?.() }
  socket.on('data', onData)
  socket.on('error', onError)
  socket.on('close', () => onError())
  return {
    detach: () => socket.off('data', onData),
    async expect(code) {
      while (!replies.length) {
        if (failures.length) throw failures[0]
        await new Promise((resolve) => { waiting = resolve })
      }
      const reply = replies.shift()
      if (reply.code !== code) throw new Error(`SMTP expected ${code}, got: ${reply.text}`)
      return reply.text
    },
    send(line, code) {
      socket.write(line + '\r\n')
      return this.expect(code)
    },
  }
}

export async function sendSmtp(url, message, { tls: tlsOptions = {}, timeout = 20_000 } = {}) {
  const server = new URL(url)
  const secure = server.protocol === 'smtps:'
  const host = server.hostname
  const port = Number(server.port || (secure ? 465 : 587))
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host)
  let socket = secure ? tlsConnect({ host, port, servername: host, ...tlsOptions }) : tcp({ host, port })
  let timer
  const work = async () => {
    let smtp = session(socket)
    await smtp.expect(220)
    let features = await smtp.send('EHLO tindahan', 250)
    let encrypted = secure
    if (!secure && /STARTTLS/i.test(features)) {
      await smtp.send('STARTTLS', 220)
      smtp.detach()
      socket = tlsConnect({ socket, servername: host, ...tlsOptions })
      await new Promise((resolve, reject) => { socket.once('secureConnect', resolve); socket.once('error', reject) })
      smtp = session(socket)
      features = await smtp.send('EHLO tindahan', 250)
      encrypted = true
    }
    if (server.username) {
      if (!encrypted && !local) throw new Error('Refusing to send SMTP credentials without TLS')
      const auth = Buffer.from(`\0${decodeURIComponent(server.username)}\0${decodeURIComponent(server.password)}`).toString('base64')
      await smtp.send(`AUTH PLAIN ${auth}`, 235)
    }
    await smtp.send(`MAIL FROM:<${message.from}>`, 250)
    await smtp.send(`RCPT TO:<${message.to}>`, 250)
    await smtp.send('DATA', 354)
    await smtp.send(buildMessage(message).replace(/^\./gm, '..') + '\r\n.', 250)
    socket.write('QUIT\r\n')
  }
  try {
    await Promise.race([
      work(),
      new Promise((_, reject) => { timer = setTimeout(reject, timeout, new Error('SMTP timed out')) }),
    ])
  } finally {
    clearTimeout(timer)
    socket.end()
    setTimeout(() => socket.destroy(), 1000).unref()
  }
}

export function createMailer(sql, config, { log = console, transport } = {}) {
  const deliver = transport ?? (config.smtpUrl
    ? (message) => sendSmtp(config.smtpUrl, message)
    : async (message) => log.info(`[mail NOT SENT, SMTP_URL is empty] to=${message.to} subject=${message.subject}\n${message.body}`))
  let timer = null
  let running = null

  async function drain() {
    for (;;) {
      // Claim one row; SKIP LOCKED keeps cluster workers from sending it twice.
      const [mail] = await sql`
        update mail_outbox set attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
        where id = (select id from mail_outbox where sent_at is null and attempts < 8 and next_attempt_at <= now()
                    order by id limit 1 for update skip locked)
        returning *`
      if (!mail) return
      try {
        await deliver({ from: config.mailFrom, to: mail.recipient, subject: mail.subject, body: mail.body })
        await sql`update mail_outbox set sent_at = now(), last_error = null where id = ${mail.id}`
      } catch (error) {
        log.error(`[mail] attempt ${mail.attempts} to ${mail.recipient} failed: ${error.message}`)
        const delay = Math.min(3600, 30 * 2 ** mail.attempts)
        await sql`update mail_outbox set last_error = ${error.message.slice(0, 500)},
          next_attempt_at = now() + ${delay} * interval '1 second' where id = ${mail.id}`
      }
    }
  }

  const flush = () => (running ??= drain()
    .catch((error) => log.error(`[mail] outbox: ${error.message}`))
    .finally(() => { running = null }))

  return {
    flush,
    start() {
      timer = setInterval(() => {
        flush()
        sql`delete from rate_limits where reset_at < now()`.catch(() => {})
        sql`delete from sessions where expires_at < now()`.catch(() => {})
      }, 15_000)
      flush()
    },
    async stop() {
      clearInterval(timer)
      await running
    },
  }
}
