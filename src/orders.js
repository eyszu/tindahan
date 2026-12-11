import { HttpError } from 'mortred'
import { isUuid } from './db.js'
import { isEmail } from './mail.js'
import { money } from './themes.js'

export const MAX_QTY = 99
export const MAX_LINES = 30

/** The cart is a cookie of "uuid:qty" pairs. Prices always come from the database. */
export function readCart(req) {
  const cart = new Map()
  for (const part of String(req.cookies.cart ?? '').split(',').slice(0, MAX_LINES)) {
    const [id, quantity] = part.split(':')
    const count = Math.min(MAX_QTY, Math.floor(Number(quantity)))
    if (isUuid(id) && count > 0) cart.set(id, count)
  }
  return cart
}

export function writeCart(req, res, cart) {
  const value = [...cart].map(([id, q]) => `${id}:${q}`).join(',')
  const options = { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 14 * 24 * 3600_000 }
  if (value) res.cookie('cart', value, options)
  else res.clearCookie('cart')
}

export async function cartLines(sql, cart) {
  if (!cart.size) return { items: [], subtotal_cents: 0 }
  const rows = await sql`
    select p.id, p.title, p.price_cents, p.stock,
      (select i.id from product_images i where i.product_id = p.id order by position limit 1) as image_id
    from products p where p.published and p.id in ${sql([...cart.keys()])}`
  const byId = new Map(rows.map((r) => [r.id, r]))
  const items = [...cart].filter(([id]) => byId.has(id)).map(([id, quantity]) => {
    const product = byId.get(id)
    return { ...product, quantity, total_cents: product.price_cents * quantity, available: product.stock >= quantity }
  })
  return { items, subtotal_cents: items.reduce((sum, i) => sum + i.total_cents, 0) }
}

export function validateCustomer(body = {}) {
  const text = (key, max) => (typeof body[key] === 'string' ? body[key].replace(/\r/g, '').trim().slice(0, max) : '')
  const values = {
    name: text('name', 80).replace(/\n/g, ' '),
    email: text('email', 254).toLowerCase(),
    phone: text('phone', 30),
    address: text('address', 400),
    note: text('note', 500),
  }
  const errors = []
  if (!values.name) errors.push('Enter your name.')
  if (!isEmail(values.email)) errors.push('Enter a valid email address.')
  if (!/^[0-9+() -]{7,30}$/.test(values.phone)) errors.push('Enter a valid phone number.')
  if (values.address.length < 10) errors.push('Enter your full delivery address.')
  return { values, errors }
}

const orderCode = () => 'TD-' + Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex').toUpperCase()

const lines = (items, currency) => items.map((i) => `  ${i.quantity} x ${i.title}  ${money(i.price_cents * i.quantity, currency)}`).join('\n')

function emails(order, items, store, baseUrl, adminEmail) {
  const total = `Subtotal: ${money(order.subtotal_cents, order.currency)}\nShipping: ${money(order.shipping_cents, order.currency)}\nTotal:    ${money(order.total_cents, order.currency)}`
  return [
    {
      to: order.email,
      subject: `${store.store_name}: we received your order ${order.code}`,
      body: `Hi,\n\nThank you for your order ${order.code}.\n\n${lines(items, order.currency)}\n\n${total}\n\nNo payment has been taken. We will contact you to arrange payment and delivery.\n\n${store.store_name}\n${baseUrl}`,
    },
    {
      to: store.seller_email || adminEmail,
      subject: `New order ${order.code} (${money(order.total_cents, order.currency)})`,
      body: `New order ${order.code}\n\n${lines(items, order.currency)}\n\n${total}\n\nCustomer: ${order.customer_name}\nEmail: ${order.email}\nPhone: ${order.phone}\nAddress:\n${order.address}\n\nNote: ${order.note || '(none)'}\n\n${baseUrl}/admin/orders/${order.id}`,
    },
  ]
}

/**
 * Create the order, take stock and queue both emails atomically.
 * `token` makes a double-submitted form return the first order.
 */
export async function placeOrder(sql, { cart, customer, token, store, config }) {
  return sql.begin(async (tx) => {
    // Requests with the same token queue here, so the second one sees the first one's order.
    await tx`select pg_advisory_xact_lock(hashtext(${token}))`
    const [previous] = await tx`select * from orders where checkout_token = ${token}`
    if (previous) return previous
    const items = []
    // Lock rows in a fixed order to avoid deadlocks between concurrent checkouts.
    for (const [id, quantity] of [...cart].sort(([a], [b]) => a.localeCompare(b))) {
      const [product] = await tx`update products set stock = stock - ${quantity}
        where id = ${id} and published and stock >= ${quantity} returning id, title, price_cents`
      if (!product) throw new HttpError(409, 'An item in your cart is no longer available in that quantity.', { code: 'ERR_OUT_OF_STOCK' })
      items.push({ ...product, quantity })
    }
    if (!items.length) throw new HttpError(409, 'Your cart is empty.', { code: 'ERR_EMPTY_CART' })
    const subtotal = items.reduce((sum, i) => sum + i.price_cents * i.quantity, 0)
    const shipping = Number(store.shipping_fee_cents) || 0
    const [row] = await tx`
      insert into orders (code, checkout_token, customer_name, email, phone, address, note, currency, subtotal_cents, shipping_cents, total_cents)
      values (${orderCode()}, ${token}, ${customer.name}, ${customer.email}, ${customer.phone}, ${customer.address}, ${customer.note},
              ${store.currency}, ${subtotal}, ${shipping}, ${subtotal + shipping})
      returning *`
    for (const item of items) {
      await tx`insert into order_items (order_id, product_id, title, price_cents, quantity)
        values (${row.id}, ${item.id}, ${item.title}, ${item.price_cents}, ${item.quantity})`
    }
    for (const mail of emails(row, items, store, config.baseUrl, config.adminEmail)) {
      await tx`insert into mail_outbox (recipient, subject, body) values (${mail.to}, ${mail.subject}, ${mail.body})`
    }
    return row
  })
}

/** Cancelling returns stock; un-cancelling takes it again. */
export async function setOrderStatus(sql, id, status) {
  await sql.begin(async (tx) => {
    const [order] = await tx`select status from orders where id = ${id} for update`
    if (!order) throw new HttpError(404, 'Order not found')
    if (order.status === status) return
    const direction = status === 'cancelled' ? 1 : order.status === 'cancelled' ? -1 : 0
    if (direction) {
      const items = await tx`select product_id, quantity from order_items where order_id = ${id} and product_id is not null order by product_id`
      for (const item of items) {
        const [row] = await tx`update products set stock = stock + ${direction * item.quantity}
          where id = ${item.product_id} and stock + ${direction * item.quantity} >= 0 returning id`
        if (!row) throw new HttpError(409, 'Not enough stock to reopen this order.')
      }
    }
    await tx`update orders set status = ${status} where id = ${id}`
  })
}
