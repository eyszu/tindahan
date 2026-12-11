# Tindahan

A small Shopify-style store built on [Mortred](http://github.com/eyszu/mortred), Nunjucks and PostgreSQL (Bun's built-in client, no ORM).

## Run it

Needs Bun 1.4+ and PostgreSQL 13+.

```sh
createuser -P tindahan && createdb -O tindahan tindahan     # optional
cp .env.example .env        # set DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD
bun install
bun scripts/seed.js         # optional sample products
bun start
```

Store: http://127.0.0.1:3000 · Admin: http://127.0.0.1:3000/admin

Tables are created on start. Bun reads `.env` automatically.

## What is in it

| Area | Notes |
|---|---|
| Products | UUIDv4 URLs, up to 12 images each (stored in PostgreSQL), cover selection, stock, drafts |
| Cart and checkout | Prices always from the database; stock taken in a transaction; double submit makes one order |
| Orders | Saved with status; cancelling restores stock. **No payment gateway** |
| Email | Customer and seller, queued in the same transaction as the order, retried with backoff |
| Journal | Markdown; raw HTML is escaped and unsafe links removed |
| Themes | Palengke, Capiz, Gabi, Banig; colour and font settings; ZIP import and export |
| Google tag | Admin → Settings. Accepts a `G-`, `GT-`, `AW-`, `DC-` or `GTM-` ID, storefront only |

## Email

With `SMTP_URL` empty, emails are only **printed to the console**. For real delivery:

```
SMTP_URL=smtps://user:password@smtp.example.com:465
MAIL_FROM=shop@yourdomain.com
```

URL-encode special characters in the password (`@` is `%40`). Set up SPF and DKIM for your domain.
A message is tried 8 times, then stays in `mail_outbox` with `last_error`. Delivery is at-least-once:
a crash right after sending can send one email twice.

## Rate limits

| Route | Limit |
|---|---|
| Everything, per IP, per process | 600 / minute |
| Cart changes | 60 / minute |
| Checkout | 8 / 10 minutes per IP, 5 / hour per email address |
| Admin sign-in | 5 / 15 minutes |
| Theme import | 20 / hour |

All but the first are counted in PostgreSQL, so they hold across workers. **Behind nginx you must set
`TRUST_PROXY=loopback`**, or every visitor shares one limit.

## Production

1. `NODE_ENV=production`, a strong `ADMIN_PASSWORD`, `BASE_URL=https://yourdomain`
2. `TRUST_PROXY=loopback`, `HOST=127.0.0.1`, `WORKERS=` number of cores (Linux)
3. Use `deploy/nginx.conf` for TLS
4. Back up PostgreSQL; it holds everything, including images and imported themes

## Writing themes

Export any built-in theme to get a complete, working starting point.

```
theme.json            { "name": "...", "settings": { "accent": "#146c4a", ... } }
templates/*.njk       base, layout, nav, partials, home, products, product, cart,
                      checkout, thanks, journal, article, error
assets/*              css, js, png, jpg, webp, gif, svg, woff2
```

A missing template falls back to the shared default. Settings become CSS variables.

| Variable | Pages |
|---|---|
| `store.name`, `.tagline`, `.currency`; `theme.settings`, `theme.assets`; `cart.count`; `path`; `year` | all |
| `products` (`id`, `title`, `price_cents`, `stock`, `image_id`) | home, products |
| `q`, `page`, `has_next` | products |
| `product`, `images` | product |
| `items`, `subtotal_cents` | cart, checkout, thanks (`items` only) |
| `shipping_cents`, `total_cents`, `values`, `errors`, `token` | checkout |
| `order` | thanks |
| `posts` (`slug`, `title`, `excerpt`, `published_at`) | home, journal |
| `post` (`title`, `html`, `published_at`) | article |
| `status`, `message` | error |

Filters: Nunjucks built-ins plus `money` and `date`. Checkout must post `token`, `name`, `email`,
`phone`, `address`, `note` to `/checkout`.

## Theme safety

Stock Nunjucks lets a crafted template run code on the server. Tindahan rejects the risky constructs
at import and limits templates to an object's own properties (`src/sandbox.js`). Some things are
therefore unavailable in themes: regular-expression literals, backslashes in template strings, calling
anything but plain names, and string or array methods such as `.indexOf()`.

This is a defence, not a guarantee. It does not limit CPU or memory, and a theme's HTML and JavaScript
run in your visitors' browsers and, on the same site, in yours while you are signed in.
**Import only themes you trust.** Keep Nunjucks pinned and rerun the tests before upgrading it.

## Tests

```sh
createdb -O tindahan tindahan_test     # WARNING: the tests wipe this database
bun test
```

Override with `TEST_DATABASE_URL`.

## Not included

Payments, customer accounts, product variants, collections, discounts, order emails in HTML,
multiple admin users, and an in-admin template editor.
