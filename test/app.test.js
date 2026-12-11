import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createServer } from 'node:net'
import { createApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { renderMarkdown } from '../src/markdown.js'
import { sendSmtp } from '../src/mail.js'
import { unzip, zip } from '../src/zip.js'

const url = process.env.TEST_DATABASE_URL ?? 'postgres://tindahan:tindahan@127.0.0.1:5432/tindahan_test'
const config = loadConfig({
  DATABASE_URL: url, ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'a-long-test-password',
  NODE_ENV: 'production', MAIL_FROM: 'shop@example.com',
})
const sent = []
const quiet = { info() {}, warn() {}, error() {} }
let ctx
let base
let admin = ''

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

beforeAll(async () => {
  const sql = new Bun.SQL(url)
  await sql.unsafe('drop schema public cascade; create schema public')
  await sql.end()
  ctx = await createApp(config, { log: quiet, transport: async (m) => sent.push(m) })
  base = `http://127.0.0.1:${ctx.app.listen({ port: 0, hostname: '127.0.0.1', signals: false }).port}`
  const login = await post('/admin/login', new URLSearchParams({ email: 'owner@example.com', password: 'a-long-test-password' }))
  admin = login.headers.getSetCookie()[0].split(';')[0]
})
afterAll(() => ctx.app.close())

const get = (path, cookie = '') => fetch(base + path, { redirect: 'manual', headers: { cookie } })
const post = (path, body, cookie = '', headers = {}) => fetch(base + path, {
  method: 'POST', body, redirect: 'manual', headers: { cookie, origin: base, ...headers },
})
const form = (data) => new URLSearchParams(data)

async function createProduct(title, stock = 5, images = 2) {
  const data = new FormData()
  for (const [k, v] of Object.entries({ title, description: 'Good <script>alert(1)</script>', price: '149.50', stock: String(stock), published: 'on' })) data.append(k, v)
  for (let i = 0; i < images; i++) data.append('images', new Blob([PNG], { type: 'image/png' }), `p${i}.png`)
  const response = await post('/admin/products', data, admin)
  expect(response.status).toBe(303)
  return response.headers.get('location').match(/products\/([0-9a-f-]{36})/)[1]
}

describe('products', () => {
  test('uuid ids, several images, escaped output', async () => {
    const id = await createProduct('Barako coffee')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/)
    const html = await (await get(`/products/${id}`)).text()
    const images = [...html.matchAll(/id="img-\d" src="\/images\/([0-9a-f-]{36})"/g)].map((m) => m[1])
    expect(images).toHaveLength(2)
    expect(html).toContain('₱149.50')
    expect(html).not.toContain('<script>alert')
    const image = await get(`/images/${images[0]}`)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect((await get('/products/1')).status).toBe(404)
    await post(`/admin/products/${id}/images`, form({ image_id: images[1], action: 'cover' }), admin)
    expect((await (await get(`/products/${id}`)).text()).indexOf(images[1])).toBeLessThan((await (await get(`/products/${id}`)).text()).indexOf(images[0]))
  })

  test('a fake image is refused and nothing is saved', async () => {
    const data = new FormData()
    for (const [k, v] of Object.entries({ title: 'Fake', price: '1', stock: '1' })) data.append(k, v)
    data.append('images', new Blob(['<svg onload=1>'], { type: 'image/png' }), 'x.png')
    expect((await post('/admin/products', data, admin)).status).toBe(415)
    expect((await ctx.sql`select 1 from products where title = 'Fake'`).length).toBe(0)
  })
})

describe('checkout', () => {
  test('saves the order once, takes stock, emails seller and customer', async () => {
    const id = await createProduct('Banig mat', 3, 1)
    const added = await post('/cart/add', form({ product_id: id, quantity: '2' }))
    const cart = added.headers.getSetCookie()[0].split(';')[0]
    const page = await (await get('/checkout', cart)).text()
    const token = page.match(/name="token" value="([^"]+)"/)[1]
    const details = { token, name: 'Juan', email: 'juan@example.com', phone: '0917 123 4567', address: '12 Mabini St, Manila', note: '' }

    expect((await post('/checkout', form({ ...details, email: 'bad' }), cart)).status).toBe(422)
    sent.length = 0
    const [first, second] = await Promise.all([post('/checkout', form(details), cart), post('/checkout', form(details), cart)])
    expect([first.status, second.status]).toEqual([303, 303])
    await ctx.mailer.flush()
    await ctx.mailer.flush()
    expect(sent.map((m) => m.to).sort()).toEqual(['juan@example.com', 'owner@example.com'])
    expect((await ctx.sql`select count(*)::int as n from orders`)[0].n).toBe(1)
    expect((await ctx.sql`select stock from products where id = ${id}`)[0].stock).toBe(1)

    const thanks = first.headers.getSetCookie().find((c) => c.startsWith('last_order')).split(';')[0]
    expect(await (await get('/orders/thanks', thanks)).text()).toContain('₱299.00')

    const [order] = await ctx.sql`select id from orders`
    await post(`/admin/orders/${order.id}/status`, form({ status: 'cancelled' }), admin)
    expect((await ctx.sql`select stock from products where id = ${id}`)[0].stock).toBe(3)
  })

  test('cannot oversell', async () => {
    const id = await createProduct('Last one', 1, 0)
    const buy = () => post('/checkout', form({ token: crypto.randomUUID(), name: 'A', email: 'a@example.com', phone: '09171234567', address: '1 Rizal Avenue' }), `cart=${id}%3A1`)
    const statuses = (await Promise.all([buy(), buy(), buy()])).map((r) => r.status).sort()
    expect(statuses[0]).toBe(303)
    expect(statuses.slice(1).every((s) => s === 409 || s === 303)).toBe(true)
    expect(statuses.filter((s) => s === 303)).toHaveLength(1)
  })
})

describe('journal and google tag', () => {
  test('markdown is rendered safely', async () => {
    await post('/admin/journal', form({ title: 'Hello Journal', body: '# Hi\n\n**bold** [x](javascript:alert(1)) <img src=x onerror=1>', published: 'on' }), admin)
    const html = await (await get('/journal/hello-journal')).text()
    expect(html).toContain('<strong>bold</strong>')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('<img src=x')
    expect(renderMarkdown('[a](javascript&#58;x) [b](/ok) [c](https://e.com)')).toBe('<p><a href="#">a</a> <a href="/ok">b</a> <a href="https://e.com">c</a></p>\n')
  })

  test('tag is injected on the storefront only, and only a valid id is accepted', async () => {
    const settings = { store_name: 'Tindahan', currency: 'PHP', shipping_fee: '50' }
    expect((await post('/admin/settings', form({ ...settings, google_tag_id: "G-X');alert(1)//" }), admin)).status).toBe(422)
    expect((await post('/admin/settings', form({ ...settings, google_tag_id: 'g-abc1234' }), admin)).status).toBe(303)
    expect(await (await get('/')).text()).toContain('gtag/js?id=G-ABC1234')
    expect(await (await get('/admin', admin)).text()).not.toContain('googletagmanager')
  })
})

describe('themes', () => {
  const activate = (id) => post(`/admin/themes/${id}/activate`, null, admin)

  test('all four built-ins render every page', async () => {
    const [product] = await ctx.sql`select id from products limit 1`
    for (const id of ['palengke', 'capiz', 'gabi', 'banig']) {
      await activate(id)
      for (const path of ['/', '/products', `/products/${product.id}`, '/cart', '/journal', '/journal/hello-journal', '/nothing']) {
        const response = await get(path)
        expect(response.status).toBe(path === '/nothing' ? 404 : 200)
        expect(await response.text()).toContain(`/theme-assets/${id}/theme.css`)
      }
      expect((await get(`/checkout`, `cart=${product.id}%3A1`)).status).toBe(200)
      expect((await get(`/theme-assets/${id}/theme.css`)).headers.get('content-type')).toContain('text/css')
    }
  })

  test('export then import round-trips and can be activated', async () => {
    for (const id of ['palengke', 'capiz', 'gabi', 'banig']) {
      const exported = await get(`/admin/themes/${id}/export`, admin)
      const bytes = new Uint8Array(await exported.arrayBuffer())
      expect([...unzip(bytes).keys()]).toContain('templates/checkout.njk')
      const data = new FormData()
      data.append('theme', new Blob([bytes]), `${id}.zip`)
      const imported = await post('/admin/themes/import', data, admin)
      expect(imported.status).toBe(303)
    }
    const [row] = await ctx.sql`select id from themes where id like 'gabi-%'`
    await activate(row.id)
    expect(await (await get('/')).text()).toContain(`/theme-assets/${row.id}/theme.css`)
    expect((await post(`/admin/themes/${row.id}/delete`, null, admin)).status).toBe(409)
    await activate('palengke')
  })

  test('hostile or broken packages are rejected', async () => {
    const manifest = ['theme.json', Buffer.from('{"name":"Bad"}')]
    for (const entries of [
      [manifest, ['templates/home.njk', Buffer.from('{{ range.x["a\\"b"]() }}')]],
      [manifest, ['../../etc/passwd', Buffer.from('x')]],
      [manifest, ['templates/home.njk', Buffer.from('{% if %}')]],
      [['templates/home.njk', Buffer.from('hi')]],
      [manifest, ['assets/big.css', Buffer.alloc(3 * 1024 * 1024)]],
    ]) {
      const data = new FormData()
      data.append('theme', new Blob([zip(new Map(entries))]), 'bad.zip')
      expect((await post('/admin/themes/import', data, admin)).status).toBe(422)
    }
  })
})

describe('admin styling', () => {
  test('Bootstrap is served without a session and used by the admin only', async () => {
    const css = await get('/admin/assets/bootstrap.min.css')
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
    expect(css.headers.get('cache-control')).toContain('max-age=86400')
    expect(await (await get('/admin/login')).text()).toContain('bootstrap.min.css')
    expect(await (await get('/')).text()).not.toContain('minty')
    for (const path of ['/admin', '/admin/products', '/admin/products/new', '/admin/journal', '/admin/journal/new', '/admin/themes', '/admin/settings']) {
      const response = await get(path, admin)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('bootstrap.min.css')
      expect(html).not.toContain('style=')
    }
  })
})

describe('security', () => {
  test('admin needs a session and POSTs must be same-origin', async () => {
    expect((await get('/admin')).headers.get('location')).toBe('/admin/login')
    expect((await get('/admin/themes/gabi/export')).status).toBe(303)
    expect((await post('/admin/products', new FormData())).status).toBe(303)
    expect((await post('/admin/settings', form({}), admin, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('/cart/add', form({}), '', { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  })

  test('login is rate limited', async () => {
    const attempt = () => post('/admin/login', form({ email: 'owner@example.com', password: 'wrong' }))
    const statuses = []
    for (let i = 0; i < 7; i++) statuses.push((await attempt()).status)
    expect(statuses).toContain(401)
    expect(statuses.at(-1)).toBe(429)
  })
})

describe('smtp', () => {
  test('speaks the protocol with auth and dot-safe bodies', async () => {
    const lines = []
    const server = createServer((socket) => {
      let data = false
      let buffer = ''
      socket.write('220 hi\r\n')
      socket.on('data', (chunk) => {
        buffer += chunk
        let at
        while ((at = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          lines.push(line)
          if (data) { if (line === '.') { data = false; socket.write('250 ok\r\n') } continue }
          if (line.startsWith('EHLO')) socket.write('250-fake\r\n250 AUTH PLAIN\r\n')
          else if (line.startsWith('AUTH')) socket.write('235 ok\r\n')
          else if (line === 'DATA') { data = true; socket.write('354 go\r\n') }
          else socket.write('250 ok\r\n')
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    await sendSmtp(`smtp://u:p@127.0.0.1:${server.address().port}`, { from: 'a@b.co', to: 'c@d.co', subject: 'Order ₱\r\nBcc: x@y.z', body: '.\nhello' })
    expect(lines).toContain('RCPT TO:<c@d.co>')
    expect(lines.filter((l) => l.startsWith('Bcc'))).toHaveLength(0)
    server.close()
  })
})
