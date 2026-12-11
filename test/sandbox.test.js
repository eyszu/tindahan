import { describe, expect, test } from 'bun:test'
import nunjucks from 'nunjucks'
import { boundedRange, checkTemplate, hardenNunjucks } from '../src/sandbox.js'

hardenNunjucks()

/** What an imported theme goes through: static check, then render. */
function run(source) {
  checkTemplate(source, 't.njk')
  const env = new nunjucks.Environment(null, { autoescape: false })
  env.addGlobal('range', boundedRange)
  return env.renderString(source, { product: { title: 'x', tags: ['a'] } })
}

const MARK = '__PWNED'
const attacks = [
  `{{ 1 is 'defined"),globalThis.${MARK}=1,env.getTest("defined' }}`,
  `{{ range.constructor("globalThis.${MARK}=1")() }}`,
  `{{ range["const" + "ructor"]("globalThis.${MARK}=1")() }}`,
  `{% set k = "constructor" %}{{ cycler[k](  "globalThis.${MARK}=1")() }}`,
  `{{ constructor.constructor("globalThis.${MARK}=1")() }}`,
  `{{ product.title["con" ~ "structor"]["con" ~ "structor"]("globalThis.${MARK}=1")() }}`,
  `{{ "x" | constructor }}`,
  `{{ 1 is constructor }}`,
  `{{ product.__proto__ }}`,
  `{{ 1 is 'a"),globalThis.${MARK}=1,("' }}`,
  `{{ product["\\\\\\"),globalThis.${MARK}=1,(\\""]() }}`,
  `{% macro m("a\\"),globalThis.${MARK}=1,(\\"" = 1) %}{% endmacro %}`,
  `{% set a\`globalThis\` = 1 %}`,
  `{% for x in range(1) %}{{ x.constructor.constructor }}{% endfor %}`,
]

describe('theme sandbox', () => {
  test.each(attacks)('blocks %s', (source) => {
    let output = ''
    try { output = run(source) } catch { /* rejected is fine */ }
    expect(globalThis[MARK]).toBeUndefined()
    expect(output).not.toMatch(/native code|function |\[object/)
  })

  test('ordinary templates still work', () => {
    expect(run('{% for t in product.tags %}{{ t | upper }}{{ loop.index }}{% endfor %}{% macro m(a, b=2) %}{{ a }}{{ b }}{% endmacro %}{{ m(1) }} {{ product.title.length }} {% if x is defined %}y{% endif %}')).toBe('A112 1 ')
    expect(() => run('{% for i in range(100000) %}{% endfor %}')).toThrow(/limited/)
  })
})
