import { clusterize } from 'mortred/cluster'
import { createApp } from './app.js'
import { loadConfig } from './config.js'

const config = loadConfig()

clusterize(async () => {
  const { app, mailer } = await createApp(config)
  mailer.start()
  app.listen({ port: config.port, hostname: config.host }, () => console.log(`Tindahan on ${config.baseUrl} (pid ${process.pid})`))
}, { workers: config.workers })
