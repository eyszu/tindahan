const SAFE_URL = /^(https?:|mailto:|tel:|\/|#|\.|[^:&]*($|[/?#]))/i

/** Markdown to HTML with raw HTML escaped and only safe link schemes. */
export function renderMarkdown(source) {
  const html = Bun.markdown.html(source, { tables: true, strikethrough: true, noHtmlBlocks: true, noHtmlSpans: true, tagFilter: true })
  const guard = (attribute) => ({
    element(element) {
      const url = element.getAttribute(attribute)
      if (url !== null && !SAFE_URL.test(url.trim())) element.setAttribute(attribute, '#')
    },
  })
  return new HTMLRewriter().on('a', guard('href')).on('img', guard('src')).transform(html)
}

export const excerpt = (source, length = 180) => {
  const text = source.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '').replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim()
  return text.length > length ? text.slice(0, length).trimEnd() + '…' : text
}
