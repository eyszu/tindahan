import mortred, { HttpError } from 'mortred'
import nunjucks from 'nunjucks'
import { isUuid } from '../db.js'
import { isEmail } from '../mail.js'
import { setOrderStatus } from '../orders.js'
import { isSafeSetting, money, BUILTIN } from '../themes.js'
import { isTagId } from './store.js'

const VIEWS = new URL('../../admin/', import.meta.url).pathname
const ASSETS = new URL('../../admin/assets/', import.meta.url).pathname
const STATUSES = ['pending', 'confirmed', 'shipped', 'completed', 'cancelled']

export function imageType(bytes) {
  const hex = Buffer.from(bytes.subarray(0, 12)).toString('hex')
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) return 'image/gif'
  if (hex.startsWith('52494646') && hex.slice(16) === '57454250') return 'image/webp'
  return null
}

/** "1,234.50" -> 123450 without floating point surprises. */
export function toCents(input, label = 'Price') {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(String(input ?? '').replaceAll(',', '').trim())
  if (!match) throw new HttpError(422, `${label} must be an amount such as 149.50`)
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
}

const text = (value, max) => (typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, max) : '')
const required = (value, max, label) => {
  const clean = text(value, max)
  if (!clean) throw new HttpError(422, `${label} is required`)
  return clean
}
const uuidParam = (req, res, next, id) => next(isUuid(id) ? undefined : new HttpError(404, 'Not found'))

export function adminRoutes({ sql, settings, themes, auth, rate }) {
  const admin = mortred.Router()
  const views = new nunjucks.Environment(new nunjucks.FileSystemLoader(VIEWS), { autoescape: true })
  views.addFilter('money', (cents, currency) => money(cents, currency || 'PHP'))
  views.addFilter('amount', (cents) => (Number(cents) / 100).toFixed(2))
  views.addFilter('when', (d) => new Date(d).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }))

  const render = async (req, res, view, data = {}) => res.html(views.render(`${view}.njk`, {
    store: await settings.all(), ok: text(req.query.ok, 100), signedIn: view !== 'login' && req.path !== '/login',
    section: req.path.split('/')[1] || 'orders', ...data,
  }))
  const done = (res, path, message) => res.redirect(303, `/admin${path}?ok=${encodeURIComponent(message)}`)

  const form = mortred.urlencoded({ limit: '300kb' })
  const photos = mortred.multipart({ limit: '42mb', maxFileSize: '5mb', maxFiles: 8, maxFieldSize: '20kb' }).array('images', 8)
  const themeFile = mortred.multipart({ limit: '6mb', maxFiles: 1 }).single('theme')

  // Mounted before the no-store header (so the CSS is cached) and before auth (the login page needs it).
  admin.use('/assets', mortred.static(ASSETS, { maxAge: 86_400_000, index: false }))

  admin.use((req, res, next) => {
    res.set({
      'cache-control': 'no-store',
      // The Minty stylesheet imports the Montserrat font from Google Fonts.
      'content-security-policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    })
    return next()
  })

  admin.get('/login', (req, res) => render(req, res, 'login'))
  admin.post('/login', rate('login', 5, 15 * 60_000), form, async (req, res) => {
    if (await auth.login(req, res, req.body?.email, req.body?.password)) return res.redirect(303, '/admin')
    res.status(401)
    return render(req, res, 'login', { error: 'Wrong email or password.' })
  })

  // Everything below needs a session. Auth runs before any upload is read.
  admin.use(auth.required)
  admin.post('/logout', async (req, res) => { await auth.logout(req, res); res.redirect(303, '/admin/login') })

  // ---- orders ----
  admin.get('/', async (req, res) => {
    const orders = await sql`select id, code, customer_name, status, total_cents, currency, created_at from orders order by created_at desc limit 200`
    const [mail] = await sql`select count(*)::int as waiting from mail_outbox where sent_at is null`
    return render(req, res, 'orders', { orders: [...orders], waiting: mail.waiting })
  })
  admin.param('id', uuidParam)
  admin.get('/orders/:id', async (req, res) => {
    const [order] = await sql`select * from orders where id = ${req.params.id}`
    if (!order) throw new HttpError(404, 'Order not found')
    const items = await sql`select * from order_items where order_id = ${order.id} order by id`
    return render(req, res, 'order', { order, items: [...items], statuses: STATUSES })
  })
  admin.post('/orders/:id/status', form, async (req, res) => {
    if (!STATUSES.includes(req.body?.status)) throw new HttpError(422, 'Unknown status')
    await setOrderStatus(sql, req.params.id, req.body.status)
    done(res, `/orders/${req.params.id}`, 'Status updated')
  })

  // ---- products ----
  const productFields = (body = {}) => ({
    title: required(body.title, 150, 'Title'),
    description: text(body.description, 5000),
    price: toCents(body.price),
    stock: /^\d{1,6}$/.test(body.stock) ? Number(body.stock) : (() => { throw new HttpError(422, 'Stock must be a whole number') })(),
    published: body.published === 'on',
  })

  async function addImages(tx, productId, files = []) {
    const [{ count, next }] = await tx`select count(*)::int as count, coalesce(max(position), -1) + 1 as next from product_images where product_id = ${productId}`
    if (count + files.length > 12) throw new HttpError(422, 'A product can have at most 12 images')
    let position = next
    for (const file of files) {
      const data = await file.bytes()
      const mime = imageType(data) // trust the bytes, not the declared type
      if (!mime) throw new HttpError(415, `${file.filename} is not a PNG, JPEG, GIF or WebP image`)
      await tx`insert into product_images (product_id, mime, data, position) values (${productId}, ${mime}, ${data}, ${position++})`
    }
  }

  admin.get('/products', async (req, res) => {
    const products = await sql`select p.id, p.title, p.price_cents, p.stock, p.published,
      (select i.id from product_images i where i.product_id = p.id order by position limit 1) as image_id
      from products p order by created_at desc limit 500`
    return render(req, res, 'products', { products: [...products] })
  })
  admin.get('/products/new', (req, res) => render(req, res, 'product', { product: { published: true, stock: 1 }, images: [] }))
  admin.post('/products', photos, async (req, res) => {
    const p = productFields(req.body)
    const id = await sql.begin(async (tx) => {
      const [row] = await tx`insert into products (title, description, price_cents, stock, published)
        values (${p.title}, ${p.description}, ${p.price}, ${p.stock}, ${p.published}) returning id`
      await addImages(tx, row.id, req.files)
      return row.id
    })
    done(res, `/products/${id}`, 'Product created')
  })
  admin.get('/products/:id', async (req, res) => {
    const [product] = await sql`select * from products where id = ${req.params.id}`
    if (!product) throw new HttpError(404, 'Product not found')
    const images = await sql`select id from product_images where product_id = ${product.id} order by position`
    return render(req, res, 'product', { product, images: [...images] })
  })
  admin.post('/products/:id', photos, async (req, res) => {
    const p = productFields(req.body)
    const { id } = req.params
    await sql.begin(async (tx) => {
      const [row] = await tx`update products set title = ${p.title}, description = ${p.description}, price_cents = ${p.price},
        stock = ${p.stock}, published = ${p.published} where id = ${id} returning id`
      if (!row) throw new HttpError(404, 'Product not found')
      await addImages(tx, id, req.files)
    })
    done(res, `/products/${id}`, 'Saved')
  })
  admin.post('/products/:id/delete', async (req, res) => {
    await sql`delete from products where id = ${req.params.id}`
    done(res, '/products', 'Product deleted')
  })
  admin.post('/products/:id/images', form, async (req, res) => {
    const { id } = req.params
    const image = req.body?.image_id
    if (!isUuid(image)) throw new HttpError(422, 'Unknown image')
    if (req.body.action === 'delete') {
      await sql`delete from product_images where id = ${image} and product_id = ${id}`
    } else {
      await sql`update product_images set position = (select min(position) - 1 from product_images where product_id = ${id})
        where id = ${image} and product_id = ${id}`
    }
    done(res, `/products/${id}`, 'Images updated')
  })

  // ---- journal ----
  const slugify = (value) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80)
  async function savePost(req, id) {
    const title = required(req.body?.title, 150, 'Title')
    const body = required(req.body?.body, 50_000, 'Content')
    const slug = slugify(text(req.body.slug, 80) || title) || crypto.randomUUID().slice(0, 8)
    const published = req.body.published === 'on'
    try {
      if (!id) {
        const [row] = await sql`insert into posts (slug, title, body, published, published_at)
          values (${slug}, ${title}, ${body}, ${published}, ${published ? new Date() : null}) returning id`
        return row.id
      }
      await sql`update posts set slug = ${slug}, title = ${title}, body = ${body}, published = ${published},
        published_at = case when ${published} then coalesce(published_at, now()) else published_at end where id = ${id}`
      return id
    } catch (error) {
      if (error.errno === '23505') throw new HttpError(409, `The address "${slug}" is already used by another post`)
      throw error
    }
  }
  admin.get('/journal', async (req, res) => {
    const posts = await sql`select id, slug, title, published, created_at from posts order by created_at desc`
    return render(req, res, 'posts', { posts: [...posts] })
  })
  admin.get('/journal/new', (req, res) => render(req, res, 'post', { post: {} }))
  admin.post('/journal', form, async (req, res) => done(res, `/journal/${await savePost(req)}`, 'Post created'))
  admin.get('/journal/:id', async (req, res) => {
    const [post] = await sql`select * from posts where id = ${req.params.id}`
    if (!post) throw new HttpError(404, 'Post not found')
    return render(req, res, 'post', { post })
  })
  admin.post('/journal/:id', form, async (req, res) => done(res, `/journal/${await savePost(req, req.params.id)}`, 'Saved'))
  admin.post('/journal/:id/delete', async (req, res) => {
    await sql`delete from posts where id = ${req.params.id}`
    done(res, '/journal', 'Post deleted')
  })

  // ---- themes ----
  admin.get('/themes', async (req, res) => {
    const current = await themes.active()
    return render(req, res, 'themes', { themes: await themes.list(), active: current.id, current: await themes.themeSettings(current) })
  })
  admin.post('/themes/import', rate('theme-import', 20, 3600_000), themeFile, async (req, res) => {
    if (!req.file) throw new HttpError(422, 'Choose a .zip file')
    const theme = await themes.import(await req.file.bytes())
    done(res, '/themes', `Imported "${theme.name}". Activate it when ready.`)
  })
  admin.post('/themes/settings', form, async (req, res) => {
    const theme = await themes.active()
    const values = {}
    for (const key of Object.keys(theme.manifest.settings)) {
      const value = req.body?.[key]
      if (!isSafeSetting(value)) throw new HttpError(422, `Invalid value for ${key}`)
      values[key] = value
    }
    await settings.set({ [`theme_settings:${theme.id}`]: JSON.stringify(values) })
    done(res, '/themes', 'Theme settings saved')
  })
  admin.get('/themes/:name/export', async (req, res) => {
    const { filename, data } = await themes.export(req.params.name)
    res.attachment(filename).send(data)
  })
  admin.post('/themes/:name/activate', async (req, res) => {
    if (!await themes.load(req.params.name)) throw new HttpError(404, 'Theme not found')
    await settings.set({ active_theme: req.params.name })
    done(res, '/themes', 'Theme activated')
  })
  admin.post('/themes/:name/delete', async (req, res) => {
    const { name } = req.params
    if (BUILTIN.includes(name)) throw new HttpError(422, 'Built-in themes cannot be deleted')
    if ((await themes.active()).id === name) throw new HttpError(409, 'Activate another theme first')
    await themes.remove(name)
    done(res, '/themes', 'Theme deleted')
  })

  // ---- settings ----
  admin.get('/settings', (req, res) => render(req, res, 'settings'))
  admin.post('/settings', form, async (req, res) => {
    const body = req.body ?? {}
    const seller = text(body.seller_email, 254).toLowerCase()
    const tag = text(body.google_tag_id, 30).toUpperCase()
    const currency = text(body.currency, 3).toUpperCase()
    if (seller && !isEmail(seller)) throw new HttpError(422, 'Seller email is not valid')
    if (tag && !isTagId(tag)) throw new HttpError(422, 'Enter only the tag ID, such as G-XXXXXXX or GTM-XXXXXX')
    if (!Intl.supportedValuesOf('currency').includes(currency)) throw new HttpError(422, 'Currency must be a code such as PHP or USD')
    await settings.set({
      store_name: required(body.store_name, 60, 'Store name'),
      tagline: text(body.tagline, 140),
      seller_email: seller,
      google_tag_id: tag,
      currency,
      shipping_fee_cents: toCents(body.shipping_fee || '0', 'Shipping fee'),
    })
    done(res, '/settings', 'Settings saved')
  })

  admin.use((req, res, next) => next(new HttpError(404, 'Page not found')))
  admin.use((error, req, res, next) => {
    if (res.headersSent || !error.status || error.status >= 500) return next(error)
    res.status(error.status)
    return render(req, res, 'error', { message: error.message })
  })
  return admin
}
