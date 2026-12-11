import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { HttpError, MortredError } from 'mortred'
import nunjucks from 'nunjucks'
import { boundedRange, checkTemplate, hardenNunjucks } from './sandbox.js'
import { unzip, zip } from './zip.js'

const ROOT = new URL('../themes/', import.meta.url).pathname
export const BUILTIN = ['palengke', 'capiz', 'gabi', 'banig']
const ALLOWED = /^(theme\.json|templates\/[A-Za-z0-9_-]+\.njk|assets\/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.(css|js|png|jpe?g|webp|gif|svg|woff2))$/

function readTree(dir) {
  const files = new Map()
  const walk = (folder) => {
    for (const name of readdirSync(folder).sort()) {
      const full = join(folder, name)
      if (statSync(full).isDirectory()) walk(full)
      else files.set(relative(dir, full).replaceAll('\\', '/'), readFileSync(full))
    }
  }
  walk(dir)
  return files
}

export function parseManifest(files) {
  let manifest
  try {
    manifest = JSON.parse(files.get('theme.json').toString())
  } catch {
    throw new Error('theme.json is missing or is not valid JSON')
  }
  const name = typeof manifest.name === 'string' ? manifest.name.trim().slice(0, 60) : ''
  if (!name) throw new Error('theme.json needs a "name"')
  const settings = {}
  for (const [key, value] of Object.entries(manifest.settings ?? {})) {
    if (/^[a-z][a-z0-9_]{0,30}$/.test(key) && isSafeSetting(value)) settings[key] = value
  }
  return { name, description: String(manifest.description ?? '').slice(0, 200), settings }
}

/** Setting values are printed inside <style>, so they must not be able to leave it. */
export const isSafeSetting = (value) => typeof value === 'string' && /^[#A-Za-z0-9 ,.'"%()-]{0,100}$/.test(value)

export function money(cents, currency) {
  return new Intl.NumberFormat('en-PH', { style: 'currency', currency }).format(Number(cents) / 100)
}

const date = (value) => new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeZone: 'Asia/Manila' }).format(new Date(value))

export function createThemes(sql, settings) {
  hardenNunjucks()
  const base = readTree(join(ROOT, '_base'))
  const builtins = new Map(BUILTIN.map((id) => [id, readTree(join(ROOT, id))]))
  const cache = new Map() // id -> { revision, files, manifest, env }

  function build(id, files, revision, trusted) {
    const loader = {
      getSource(name) {
        const path = 'templates/' + name
        const source = files.get(path) ?? base.get(path)
        if (!source) throw new Error(`template not found: ${name}`)
        const text = source.toString()
        if (!trusted && files.has(path)) checkTemplate(text, path)
        return { src: text, path: `${id}/${path}`, noCache: false }
      },
    }
    const env = new nunjucks.Environment(loader, { autoescape: true })
    env.addGlobal('range', boundedRange)
    env.addFilter('money', (cents, currency) => money(cents, currency || env.currency || 'PHP'))
    env.addFilter('date', date)
    return { id, revision, files, manifest: parseManifest(files), env }
  }

  async function load(id) {
    if (builtins.has(id)) {
      if (!cache.has(id)) cache.set(id, build(id, builtins.get(id), 'builtin', true))
      return cache.get(id)
    }
    const [row] = await sql`select revision from themes where id = ${id}`
    if (!row) return null
    if (cache.get(id)?.revision !== row.revision) {
      const rows = await sql`select path, content from theme_files where theme_id = ${id}`
      cache.set(id, build(id, new Map(rows.map((r) => [r.path, r.content])), row.revision, false))
    }
    return cache.get(id)
  }

  async function active() {
    const { active_theme } = await settings.all()
    return (await load(active_theme)) ?? load(BUILTIN[0])
  }

  /** Theme defaults overlaid with the values saved in the admin. */
  async function themeSettings(theme) {
    const saved = (await settings.all())[`theme_settings:${theme.id}`]
    return { ...theme.manifest.settings, ...(saved ? JSON.parse(saved) : null) }
  }

  return {
    load,
    active,
    themeSettings,

    async list() {
      const custom = await sql`select id, name from themes order by created_at`
      return [
        ...await Promise.all(BUILTIN.map(async (id) => ({ id, ...(await load(id)).manifest, builtin: true }))),
        ...custom.map((row) => ({ id: row.id, name: row.name, builtin: false })),
      ]
    },

    render(theme, view, context) {
      theme.env.currency = context.store.currency
      try {
        return theme.env.render(`${view}.njk`, context)
      } catch (cause) {
        throw new MortredError(`Theme "${theme.id}" failed to render ${view}: ${cause.message}`, {
          code: 'ERR_THEME_RENDER', cause, hint: 'Fix the template or switch themes at /admin/themes.',
        })
      }
    },

    async asset(id, path) {
      const theme = await load(id)
      return theme ? theme.files.get(`assets/${path}`) ?? base.get(`assets/${path}`) ?? null : null
    },

    /** A self-contained ZIP: shared templates are included, so it works on any install. */
    async export(id) {
      const theme = await load(id)
      if (!theme) throw new HttpError(404, 'Theme not found')
      const files = new Map([...base, ...theme.files])
      const manifest = { ...theme.manifest, settings: await themeSettings(theme) }
      files.set('theme.json', Buffer.from(JSON.stringify(manifest, null, 2)))
      return { filename: `${id}.zip`, data: zip(files) }
    },

    async import(buffer) {
      let files
      let manifest
      try {
        const entries = [...unzip(buffer)].filter(([p]) => !p.startsWith('__MACOSX/') && !p.endsWith('.DS_Store'))
        // Accept a ZIP of the theme folder itself as well as of its contents.
        const prefix = entries.some(([p]) => p === 'theme.json') ? '' : (entries.find(([p]) => /^[^/]+\/theme\.json$/.test(p))?.[0].slice(0, -'theme.json'.length) ?? '')
        files = new Map()
        for (const [path, content] of entries) {
          const clean = path.startsWith(prefix) ? path.slice(prefix.length) : path
          if (!ALLOWED.test(clean)) throw new Error(`File not allowed in a theme: ${path}`)
          files.set(clean, content)
        }
        manifest = parseManifest(files)
        const probe = build('import-check', files, '', false)
        for (const [path, content] of files) {
          if (!path.startsWith('templates/')) continue
          checkTemplate(content.toString(), path)
          probe.env.getTemplate(path.slice('templates/'.length), true) // compile now, fail at import
        }
      } catch (error) {
        throw new HttpError(422, `Theme import failed: ${error.message}`, { code: 'ERR_THEME_IMPORT' })
      }

      const slug = manifest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'theme'
      const id = `${slug}-${crypto.randomUUID().slice(0, 8)}`
      await sql.begin(async (tx) => {
        await tx`insert into themes (id, name) values (${id}, ${manifest.name})`
        for (const [path, content] of files) {
          await tx`insert into theme_files (theme_id, path, content) values (${id}, ${path}, ${content})`
        }
      })
      return { id, name: manifest.name }
    },

    async remove(id) {
      await sql`delete from themes where id = ${id}`
      cache.delete(id)
    },
  }
}
