import { HttpError } from 'mortred'

export function securityHeaders(req, res, next) {
  res.set({
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'SAMEORIGIN',
  })
  if (req.secure) res.set('strict-transport-security', 'max-age=31536000')
  return next()
}

/** CSRF protection that needs no token in theme templates. */
export function sameOrigin(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  const site = req.get('sec-fetch-site')
  const origin = req.get('origin')
  let allowed = site ? site === 'same-origin' || site === 'none' : true
  if (allowed && origin) {
    try {
      allowed = new URL(origin).host === req.host
    } catch {
      allowed = false
    }
  }
  if (!allowed) throw new HttpError(403, 'Cross-site request blocked', { code: 'ERR_CROSS_ORIGIN', hint: 'Behind a proxy, pass the Host header through and set TRUST_PROXY.' })
  return next()
}

const hash = (token) => new Bun.CryptoHasher('sha256').update(token).digest('hex')

export async function createAuth(sql, config) {
  const passwordHash = await Bun.password.hash(config.adminPassword)
  const cookie = 'td_admin'
  return {
    async login(req, res, email, password) {
      const passwordOk = await Bun.password.verify(String(password ?? '').slice(0, 200) || ' ', passwordHash)
      if (!passwordOk || String(email ?? '').trim().toLowerCase() !== config.adminEmail) return false
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
      await sql`insert into sessions (token_hash, expires_at) values (${hash(token)}, now() + interval '7 days')`
      res.cookie(cookie, token, { path: '/admin', httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 7 * 24 * 3600_000 })
      return true
    },
    async logout(req, res) {
      if (req.cookies[cookie]) await sql`delete from sessions where token_hash = ${hash(req.cookies[cookie])}`
      res.clearCookie(cookie, { path: '/admin' })
    },
    async required(req, res, next) {
      const token = req.cookies[cookie]
      if (token) {
        const [row] = await sql`select 1 as ok from sessions where token_hash = ${hash(token)} and expires_at > now()`
        if (row) return next()
      }
      return res.redirect(303, '/admin/login')
    },
  }
}
