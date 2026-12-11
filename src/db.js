const SCHEMA = new URL('./schema.sql', import.meta.url).pathname

export async function connect(url) {
  const sql = new Bun.SQL(url, { max: 10 })
  const schema = await Bun.file(SCHEMA).text()
  // The advisory lock lets several workers start at once without racing on DDL.
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(727274)`
    await tx.unsafe(schema)
  })
  return sql
}

export const isUuid = (value) =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

const DEFAULTS = {
  store_name: 'Tindahan',
  tagline: 'Fresh goods from a neighbourhood store',
  seller_email: '',
  currency: 'PHP',
  shipping_fee_cents: '0',
  google_tag_id: '',
  active_theme: 'palengke',
}

/** Settings with a short cache, so every worker sees a change within 2 seconds. */
export function settingsStore(sql) {
  let cache = null
  let loadedAt = 0
  return {
    async all() {
      if (!cache || Date.now() - loadedAt > 2000) {
        const rows = await sql`select key, value from settings`
        cache = { ...DEFAULTS, ...Object.fromEntries(rows.map((r) => [r.key, r.value])) }
        loadedAt = Date.now()
      }
      return cache
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) {
        await sql`insert into settings (key, value) values (${key}, ${String(value)})
          on conflict (key) do update set value = excluded.value`
      }
      cache = null
    },
  }
}

/** Shared rate-limit counters, so limits hold across cluster workers. */
export function pgRateStore(sql) {
  return {
    async hit(key, windowMs) {
      const [row] = await sql`
        insert into rate_limits as r (key, count, reset_at)
        values (${key}, 1, now() + ${windowMs} * interval '1 millisecond')
        on conflict (key) do update set
          count = case when r.reset_at <= now() then 1 else r.count + 1 end,
          reset_at = case when r.reset_at <= now() then excluded.reset_at else r.reset_at end
        returning count, reset_at`
      return { count: row.count, resetAt: row.reset_at.getTime() }
    },
  }
}
