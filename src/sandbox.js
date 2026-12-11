// Nunjucks is not designed for untrusted templates. Imported themes are untrusted,
// so this module (1) rejects template constructs that reach the compiler unescaped
// and (2) restricts every runtime lookup to an object's own properties.
import nunjucks from 'nunjucks'

const { runtime, nodes, parser } = nunjucks
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN = new Set(['constructor', 'prototype', '__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'])
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const safeName = (name) => typeof name === 'string' && IDENT.test(name) && !FORBIDDEN.has(name)

export class UnsafeTemplateError extends Error {}

export function checkTemplate(source, file) {
  let root
  try {
    root = parser.parse(source)
  } catch (error) {
    throw new UnsafeTemplateError(`${file}: ${error.message}`)
  }
  const fail = (node, why) => {
    throw new UnsafeTemplateError(`${file}:${(node.lineno ?? 0) + 1}: ${why}`)
  }
  const name = (node, what) => {
    if (!(node instanceof nodes.Symbol) || !safeName(node.value)) fail(node ?? {}, `${what} must be a plain name`)
  }
  const callee = (node) => {
    if (node instanceof nodes.Symbol) return name(node, 'function name')
    if (node instanceof nodes.LookupVal && node.val instanceof nodes.Literal
      && (typeof node.val.value === 'number' || safeName(node.val.value))) return callee(node.target)
    if (node instanceof nodes.FunCall) return // checked when visited
    fail(node, 'only plain names such as a.b() can be called')
  }

  const visit = (node) => {
    if (node instanceof nodes.TemplateData) return
    if (node instanceof nodes.Symbol) {
      if (!safeName(node.value)) fail(node, `"${node.value}" is not an allowed name`)
    } else if (node instanceof nodes.Literal) {
      const value = node.value
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) fail(node, 'regular expression literals are not allowed')
      if (typeof value === 'string' && value.includes('\\')) fail(node, 'backslashes are not allowed in template strings')
    }

    if (node instanceof nodes.FunCall && !(node instanceof nodes.Filter)) callee(node.name)
    if (node instanceof nodes.Filter) name(node.name, 'filter name')
    if (node instanceof nodes.Is) {
      const right = node.right
      if (right instanceof nodes.Literal) {
        if (right.value !== null && typeof right.value !== 'boolean') fail(node, 'test name must be a plain name')
      } else {
        name(right instanceof nodes.FunCall ? right.name : right, 'test name')
      }
    }
    if (node instanceof nodes.KeywordArgs) for (const pair of node.children) name(pair.key, 'argument name')
    if (node instanceof nodes.Block || node instanceof nodes.Macro) name(node.name, 'block or macro name')
    if (node instanceof nodes.Set) for (const target of node.targets) name(target, 'variable name')
    if (node instanceof nodes.For) {
      for (const target of node.name instanceof nodes.Array ? node.name.children : [node.name]) name(target, 'loop variable')
    }
    if (node instanceof nodes.Import) name(node.target, 'import name')
    if (node instanceof nodes.FromImport) {
      for (const item of node.names.children) {
        if (item instanceof nodes.Pair) { name(item.key, 'import name'); name(item.value, 'import alias') } else name(item, 'import name')
      }
    }
    if (node instanceof nodes.CallExtension) fail(node, 'extensions are not allowed')
    node.iterFields((field) => {
      for (const child of Array.isArray(field) ? field : [field]) if (child instanceof nodes.Node) visit(child)
    })
  }
  visit(root)
}

let installed = false

/** Patch the shared Nunjucks runtime. Safe to call more than once. */
export function hardenNunjucks() {
  if (installed) return
  installed = true

  runtime.memberLookup = (object, key) => {
    if (object === undefined || object === null || FORBIDDEN.has(String(key)) || !own(Object(object), key)) return undefined
    const value = object[key]
    return typeof value === 'function' ? (...args) => value.apply(object, args) : value
  }
  const Frame = runtime.Frame.prototype
  Frame.get = function (key) { return own(this.variables, key) ? this.variables[key] ?? null : null }
  Frame.lookup = function (key) {
    return own(this.variables, key) && this.variables[key] !== undefined ? this.variables[key] : this.parent?.lookup(key)
  }
  Frame.resolve = function (key, forWrite) {
    if (own(this.variables, key) && this.variables[key] !== undefined) return this
    return forWrite && this.isolateWrites ? undefined : this.parent?.resolve(key)
  }
  runtime.contextOrFrameLookup = (context, frame, key) => {
    const local = frame.lookup(key)
    if (local !== undefined) return local
    if (own(context.ctx, key)) return context.ctx[key]
    return own(context.env.globals, key) ? context.env.globals[key] : undefined
  }

  const Env = nunjucks.Environment.prototype
  for (const [method, table, label] of [['getFilter', 'filters', 'filter'], ['getTest', 'tests', 'test']]) {
    Env[method] = function (key) {
      if (!own(this[table], key)) throw new Error(`${label} not found: ${key}`)
      return this[table][key]
    }
  }
}

/** range() that cannot be used to exhaust memory. */
export function boundedRange(start, stop, step = 1) {
  if (stop === undefined) { stop = start; start = 0 }
  const out = []
  for (let i = start; step > 0 ? i < stop : i > stop; i += step) {
    if (out.length >= 1000 || !step) throw new Error('range() is limited to 1000 items')
    out.push(i)
  }
  return out
}
