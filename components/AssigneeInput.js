import { useState, useEffect, useRef } from 'react'

// Assignee picker. Only people added in the task manager (`options`, from
// /api/assignees) can be picked — typed text never becomes an assignee; the server
// refuses unknown names too (lib/assignee-check.js). Names already on the task are
// shown and can be removed, even if that person is no longer in the list.

export default function AssigneeInput({ value = [], options = [], onChange, onQueryChange }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const wrapRef = useRef(null)

  const matches = options
    .filter(o => !value.includes(o.name))
    .filter(o => o.name.toLowerCase().includes(query.trim().toLowerCase()))
    .slice(0, 8)

  useEffect(() => {
    function onDoc(e) { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  // A typed name counts only if it is exactly someone's name (any case).
  function person(text) {
    const t = text.trim().toLowerCase()
    return t ? options.find(o => o.name.toLowerCase() === t) : null
  }

  function add(name) {
    if (!name || value.includes(name)) return
    onChange([...value, name])
    setQuery('')
    onQueryChange?.('')
    setActive(0)
    setOpen(false)
  }

  function remove(name) {
    onChange(value.filter(a => a !== name))
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive(a => Math.min(a + 1, matches.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
    else if (e.key === 'Enter') {
      e.preventDefault()
      if (matches[active]) add(matches[active].name)
      else if (person(query)) add(person(query).name)
    }
    else if (e.key === 'Backspace' && !query && value.length) remove(value[value.length - 1])
    // Swallowed so an enclosing quick-add form doesn't also close on the same Esc.
    else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) }
  }

  return (
    <div className="assignee-input" ref={wrapRef}>
      <span className="task-assignees-label">Assignees:</span>
      <div className="assignee-input-field">
        {value.map(name => (
          <span key={name} className="assignee-token">
            {name}
            <button type="button" className="assignee-token-x" onClick={() => remove(name)} aria-label={`Remove ${name}`}>×</button>
          </span>
        ))}
        <input
          className="assignee-input-text"
          placeholder={value.length ? '' : 'Pick a person…'}
          value={query}
          onChange={e => { setQuery(e.target.value); onQueryChange?.(e.target.value); setOpen(true); setActive(0) }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          onBlur={() => {
            const p = person(query)
            if (p) add(p.name)
            else if (query) { setQuery(''); onQueryChange?.('') }
          }}
        />
      </div>
      {open && query.trim() && matches.length === 0 && (
        <div className="assignee-suggest">
          <div className="assignee-suggest-empty">No one called “{query.trim()}” in the task manager.</div>
        </div>
      )}
      {open && matches.length > 0 && (
        <div className="assignee-suggest">
          {matches.map((o, i) => (
            <div
              key={o.name}
              className={`assignee-suggest-item ${i === active ? 'active' : ''}`}
              onMouseDown={e => { e.preventDefault(); add(o.name) }}
              onMouseEnter={() => setActive(i)}
            >
              {o.name}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
