import mortred, { HttpError } from 'mortred'
import { isUuid } from '../db.js'
import { excerpt, renderMarkdown } from '../markdown.js'
import { cartLines, MAX_LINES, MAX_QTY, placeOrder, readCart, validateCustomer, writeCart } from '../orders.js'

const PAGE = 12
const TAG = /^(G|GT|AW|DC|GTM)-[A-Z0-9-]{4,20}$/
export const isTagId = (value) => TAG.test(value)

/** Injected here rather than in templates, so every theme gets it. */
export function injectGoogleTag(html, id) {
  if (!isTagId(id)) return html
  let head
  let body = ''
  if (id.startsWith('GTM-')) {
    head = `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s);j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i;f.parentNode.insertBefore(j,f)})(window,document,'script','dataLayer','${id}')</script>`
    body = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${id}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`
  } else {
    head = `<script async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config','${id}')</script>`
  }
  const after = (source, tag, snippet) => {
    const match = new RegExp(`<${tag}(\\s[^>]*)?>`, 'i').exec(source)
    if (!match) return snippet + source
    const at = match.index + match[0].length
    return source.slice(0, at) + snippet + source.slice(at)
  }
  const withHead = after(html, 'head', head)
  return body ? after(withHead, 'body', body) : withHead
}

export function storeRoutes({ sql, settings, themes, mailer, config, rate }) {
  const store = mortred.Router()
  const form = mortred.urlencoded({ limit: '16kb', parameterLimit: 80 })

  async function page(req, res, view, data = {}) {
    const all = await settings.all()
    const theme = await themes.active()
    const cart = readCart(req)
    const html = themes.render(theme, view, {
      store: { name: all.store_name, tagline: all.tagline, currency: all.currency },
      theme: { id: theme.id, name: theme.manifest.name, settings: await themes.themeSettings(theme), assets: `/theme-assets/${theme.id}` },
      cart: { count: [...cart.values()].reduce((a, b) => a + b, 0) },
      path: req.path,
      year: new Date().getFullYear(),
      ...data,
    })
    res.html(injectGoogleTag(html, all.google_tag_id))
  }
  store.page = page

  const listing = (limit, offset, search) => sql`
    select p.id, p.title, p.price_cents, p.stock,
      (select i.id from product_images i where i.product_id = p.id order by position limit 1) as image_id
    from products p where p.published and (${search} = '' or position(lower(${search}) in lower(p.title)) > 0)
    order by p.created_at desc, p.id limit ${limit} offset ${offset}`

  const posts = async (limit) => (await sql`select slug, title, body, published_at from posts where published order by published_at desc limit ${limit}`)
    .map((p) => ({ slug: p.slug, title: p.title, published_at: p.published_at.toISOString(), excerpt: excerpt(p.body) }))

  store.get('/', async (req, res) => page(req, res, 'home', { products: await listing(8, 0, ''), posts: await posts(3) }))

  store.get('/products', async (req, res) => {
    const number = Math.min(1000, Math.max(1, Math.floor(Number(req.query.page)) || 1))
    const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : ''
    const rows = await listing(PAGE + 1, (number - 1) * PAGE, search)
    return page(req, res, 'products', { products: rows.slice(0, PAGE), q: search, page: number, has_next: rows.length > PAGE })
  })

  store.get('/products/:id', async (req, res, next) => {
    const { id } = req.params
    if (!isUuid(id)) return next()
    const [product] = await sql`select id, title, description, price_cents, stock from products where id = ${id} and published`
    if (!product) return next()
    const images = await sql`select id from product_images where product_id = ${id} order by position`
    return page(req, res, 'product', { product: { ...product }, images: [...images] })
  })

  store.get('/images/:id', async (req, res, next) => {
    const { id } = req.params
    if (!isUuid(id)) return next()
    const [image] = await sql`select mime, data from product_images where id = ${id}`
    if (!image) return next()
    // An image id never changes content.
    res.set({ 'content-type': image.mime, 'cache-control': 'public, max-age=31536000, immutable' }).send(image.data)
  })

  store.get('/theme-assets/:theme/*file', async (req, res, next) => {
    const data = await themes.asset(req.params.theme, req.params.file)
    if (!data) return next()
    res.type(req.params.file.slice(req.params.file.lastIndexOf('.')))
    // Stops a script inside an SVG from running if it is opened directly.
    res.set({ 'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'cache-control': 'public, max-age=300' })
    res.send(data)
  })

  const showCart = async (req, res) => {
    const { items, subtotal_cents } = await cartLines(sql, readCart(req))
    return page(req, res, 'cart', { items, subtotal_cents })
  }
  store.get('/cart', showCart)

  const cartLimit = rate('cart', 60, 60_000)
  store.post('/cart/add', cartLimit, form, async (req, res) => {
    const id = req.body?.product_id
    const quantity = Math.floor(Number(req.body?.quantity ?? 1))
    if (!isUuid(id) || !(quantity > 0)) throw new HttpError(422, 'Invalid cart item')
    const cart = readCart(req)
    const [product] = await sql`select stock from products where id = ${id} and published`
    if (!product) throw new HttpError(404, 'Product not found')
    if (cart.size >= MAX_LINES && !cart.has(id)) throw new HttpError(422, 'Your cart is full')
    const total = Math.min(MAX_QTY, product.stock, (cart.get(id) ?? 0) + quantity)
    if (total > 0) cart.set(id, total)
    writeCart(req, res, cart)
    res.redirect(303, '/cart')
  })

  store.post('/cart/update', cartLimit, form, (req, res) => {
    const cart = readCart(req)
    const id = req.body?.product_id
    const quantity = Math.floor(Number(req.body?.quantity))
    if (cart.has(id)) {
      if (quantity > 0) cart.set(id, Math.min(MAX_QTY, quantity))
      else cart.delete(id)
    }
    writeCart(req, res, cart)
    res.redirect(303, '/cart')
  })

  async function checkoutPage(req, res, { values = {}, errors = [], status = 200, token = crypto.randomUUID() } = {}) {
    const { items, subtotal_cents } = await cartLines(sql, readCart(req))
    if (!items.length) return res.redirect(303, '/cart')
    const shipping_cents = Number((await settings.all()).shipping_fee_cents) || 0
    res.status(status).set('cache-control', 'no-store')
    return page(req, res, 'checkout', { items, subtotal_cents, shipping_cents, total_cents: subtotal_cents + shipping_cents, values, errors, token })
  }
  store.get('/checkout', (req, res) => checkoutPage(req, res))

  // Checkout sends email to an address the visitor types, so it is limited hard, per IP and per address.
  const perEmail = rate('order-email', 5, 3600_000, (req) => String(req.body?.email ?? '').toLowerCase().slice(0, 254))
  store.post('/checkout', rate('checkout', 8, 600_000), form, perEmail, async (req, res) => {
    const { values, errors } = validateCustomer(req.body)
    const token = isUuid(req.body?.token) ? req.body.token : crypto.randomUUID()
    if (errors.length) return checkoutPage(req, res, { values, errors, status: 422, token })
    const cart = readCart(req)
    // An empty cart with a known token is a repeated submit: show that order.
    let order
    try {
      order = await placeOrder(sql, { cart, customer: values, token, store: await settings.all(), config })
    } catch (error) {
      if (error.code === 'ERR_OUT_OF_STOCK' || error.code === 'ERR_EMPTY_CART') {
        return checkoutPage(req, res, { values, errors: [error.message], status: 409, token })
      }
      throw error
    }
    mailer.flush()
    writeCart(req, res, new Map())
    // The order is identified by a private cookie, so no order id appears in a URL (or in analytics).
    res.cookie('last_order', order.checkout_token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 3600_000 })
    res.redirect(303, '/orders/thanks')
  })

  store.get('/orders/thanks', async (req, res) => {
    const token = req.cookies.last_order
    if (!isUuid(token)) return res.redirect(303, '/')
    const [order] = await sql`select * from orders where checkout_token = ${token}`
    if (!order) return res.redirect(303, '/')
    const items = await sql`select title, price_cents, quantity, price_cents * quantity as total_cents from order_items where order_id = ${order.id}`
    res.set('cache-control', 'no-store')
    return page(req, res, 'thanks', { order: { ...order }, items: [...items] })
  })

  store.get('/journal', async (req, res) => page(req, res, 'journal', { posts: await posts(50) }))

  store.get('/journal/:slug', async (req, res, next) => {
    const [post] = await sql`select title, body, published_at from posts where slug = ${req.params.slug} and published`
    if (!post) return next()
    return page(req, res, 'article', {
      post: { title: post.title, published_at: post.published_at.toISOString(), html: renderMarkdown(post.body) },
    })
  })

  return store
}
