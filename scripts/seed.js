// bun scripts/seed.js : adds sample products and a journal entry to an empty store.
import { deflateSync } from 'node:zlib'
import { connect } from '../src/db.js'

/** A small woven-pattern PNG, so the demo needs no image files. */
function png(a, b, size = 480, cell = 40) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(Bun.hash.crc32(body) >>> 0, body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 2], 8)
  const rows = Buffer.alloc(size * (size * 3 + 1))
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const over = ((Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0 ? x : y) % 14 < 9
      rows.set(over ? a : b, y * (size * 3 + 1) + 1 + x * 3)
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

const PRODUCTS = [
  ['Barako coffee beans, 500 g', 'Dark roast liberica from Batangas.', 42000, 25, [111, 66, 38], [160, 110, 70]],
  ['Handwoven banig mat', 'Pandan leaf mat, woven by hand.', 125000, 8, [190, 70, 50], [232, 180, 80]],
  ['Calamansi marmalade', 'Small batch, 250 g jar.', 18500, 40, [230, 160, 30], [250, 205, 80]],
  ['Abaca tote bag', 'Roomy market bag with cotton lining.', 69000, 15, [150, 130, 95], [205, 190, 150]],
  ['Capiz shell tray', 'Round serving tray with brass rim.', 89000, 6, [190, 195, 200], [238, 236, 228]],
  ['Muscovado sugar, 1 kg', 'Unrefined cane sugar from Negros.', 16000, 60, [95, 55, 30], [135, 85, 45]],
]

const sql = await connect(process.env.DATABASE_URL)
const [{ n }] = await sql`select count(*)::int as n from products`
if (n === 0) {
  for (const [title, description, price, stock, a, b] of PRODUCTS) {
    const [{ id }] = await sql`insert into products (title, description, price_cents, stock) values (${title}, ${description}, ${price}, ${stock}) returning id`
    for (const [position, [x, y]] of [[a, b], [b, a]].entries()) {
      await sql`insert into product_images (product_id, mime, data, position) values (${id}, 'image/png', ${png(x, y, 480, 40 + position * 40)}, ${position})`
    }
  }
  await sql`insert into posts (slug, title, body, published, published_at) values ('opening-day', 'Opening day',
    ${'We are open.\n\nEverything here is sourced from **small makers**. Come back for new stock every week.'}, true, now()) on conflict do nothing`
  console.log('Seeded sample products and a journal entry.')
} else {
  console.log('Products already exist; nothing to do.')
}
await sql.end()
