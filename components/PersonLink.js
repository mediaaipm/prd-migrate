import Link from 'next/link'
import { useCurrentUser } from './AppShell'
import { canOpenProfile } from '../lib/roles'

export const profileHref = name => `/people/${encodeURIComponent(name)}`

// A person's name (or avatar) that opens their performance page (/people/{name}).
// Plain text for viewers who may not open it (lib/roles.js canOpenProfile). Safe inside
// clickable rows and draggable cards: the click never reaches the row, and the link
// itself is not draggable.
// `query` (e.g. "?project=x&days=7") opens the page pre-filtered.
// `decorative`: a second link to the same page right next to the name (an avatar) —
// still clickable, but skipped by Tab and screen readers so each person is one stop.
export default function PersonLink({ name, className = '', title, style, children, query = '', decorative = false }) {
  const user = useCurrentUser()
  const content = children ?? name
  if (!name || !canOpenProfile(user, name)) {
    return <span className={className} title={title} style={style} aria-hidden={decorative || undefined}>{content}</span>
  }
  const stop = e => e.stopPropagation()
  return (
    // Not prefetched: a board or table can hold dozens of names, and prefetching each
    // person's page competed with the page's own data on load.
    <Link
      prefetch={false}
      href={profileHref(name) + query}
      className={`person-link ${className}`.trim()}
      title={title || `${name} — view performance`}
      style={style}
      draggable={false}
      tabIndex={decorative ? -1 : undefined}
      aria-hidden={decorative || undefined}
      onClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onKeyDown={stop}
    >
      {content}
    </Link>
  )
}
