import mortred, { HttpError } from 'mortred'
import { connect, pgRateStore, settingsStore } from './db.js'
import { createMailer } from './mail.js'
import { adminRoutes } from './routes/admin.js'
import { storeRoutes } from './routes/store.js'
import { createAuth, sameOrigin, securityHeaders } from './security.js'
import { createThemes } from './themes.js'

export async function createApp(config, { log = console, transport, limits = true } = {}) {
  const sql = await connect(config.databaseUrl)
  const settings = settingsStore(sql)
  const themes = createThemes(sql, settings)
  const mailer = createMailer(sql, config, { log, transport })
  const auth = await createAuth(sql, config)

  const app = mortred({ trustProxy: config.trustProxy, debug: !config.production, logger: log, maxRequestBodySize: '45mb' })

  // Shared counters in Postgres for anything that writes; memory for page views.
  const shared = pgRateStore(sql)
  const rate = (name, max, windowMs, key) => limits
    ? mortred.rateLimit({ name, max, windowMs, store: shared, ...(key && { key }) })
    : (req, res, next) => next()

  app.use(securityHeaders)
  if (limits) app.use(mortred.rateLimit({ name: 'global', max: 600, windowMs: 60_000 }))
  app.use(sameOrigin)
  app.get('/healthz', async (req, res) => { await sql`select 1`; res.text('ok') })

  const store = storeRoutes({ sql, settings, themes, mailer, config, rate })
  app.use('/admin', adminRoutes({ sql, settings, themes, auth, rate }))
  app.use(store)

  app.use((req, res, next) => next(new HttpError(404, 'Page not found')))
  app.use(async (error, req, res, next) => {
    const status = error.status ?? 500
    if (req.path.startsWith('/admin') || res.headersSent) return next(error)
    // Log server errors through Mortred; render client errors with the theme.
    if (status >= 500) return next(error)
    res.status(status)
    try {
      await store.page(req, res, 'error', { status, message: error.message })
    } catch {
      next(error)
    }
  })

  app.onShutdown(async () => {
    await mailer.stop()
    await sql.end()
  })
  return { app, sql, settings, themes, mailer }
}
