export function loadConfig(env = process.env) {
  const need = (name) => {
    if (!env[name]) throw new Error(`Missing environment variable ${name} (see .env.example)`)
    return env[name]
  }
  const config = {
    databaseUrl: need('DATABASE_URL'),
    adminEmail: need('ADMIN_EMAIL').trim().toLowerCase(),
    adminPassword: need('ADMIN_PASSWORD'),
    baseUrl: (env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3000),
    workers: Number(env.WORKERS || 1),
    trustProxy: env.TRUST_PROXY || false,
    smtpUrl: env.SMTP_URL || '',
    mailFrom: env.MAIL_FROM || 'shop@localhost',
    production: env.NODE_ENV !== 'development',
  }
  if (config.production && config.adminPassword.length < 12) {
    throw new Error('ADMIN_PASSWORD must be at least 12 characters outside development')
  }
  return config
}
