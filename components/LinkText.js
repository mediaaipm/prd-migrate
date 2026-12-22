// Plain text with http(s) links made clickable. Built from React elements, so the
// text is never parsed as HTML. Trailing punctuation stays outside the link.
const URL_RE = /https?:\/\/[^\s<>"']+/g
const TRAIL_CHARS = '.,;:!?)]}\'"'
const count = (s, ch) => s.split(ch).length - 1

export function splitLinks(text) {
  const s = String(text || '')
  const parts = []
  let last = 0
  for (const m of s.matchAll(URL_RE)) {
    let url = m[0]
    // Drop trailing punctuation one char at a time, but keep a ")" that closes a
    // "(" inside the URL, e.g. a wiki link "Foo_(bar)".
    while (TRAIL_CHARS.includes(url.at(-1))) {
      if (url.at(-1) === ')' && count(url, '(') >= count(url, ')')) break
      url = url.slice(0, -1)
    }
    if (m.index > last) parts.push({ text: s.slice(last, m.index) })
    parts.push({ url })
    last = m.index + url.length
  }
  if (last < s.length) parts.push({ text: s.slice(last) })
  return parts
}

export default function LinkText({ text }) {
  return splitLinks(text).map((p, i) => (p.url
    ? <a key={i} href={p.url} target="_blank" rel="noopener noreferrer nofollow">{p.url}</a>
    : <span key={i}>{p.text}</span>))
}
