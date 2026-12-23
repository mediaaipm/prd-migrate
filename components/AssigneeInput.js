import { useState, useEffect, useRef, useId } from 'react'

// Assignee picker. Only people added in the task manager (`options`, from
// /api/assignees) can be picked — typed text never becomes an assignee; the server
// refuses unknown names too (lib/assignee-check.js). Names already on the task are
// shown and can be removed, even if that person is no longer in the list.

export default function AssigneeInput({ value = [], options = [], onChange, onQueryChange }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const wrapRef = useRef(null)
  const inputRef = useRef(null)
  const id = useId()
  const listId = `${id}-list`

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
    inputRef.current?.focus()
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) { setOpen(true); return } setActive(a => Math.min(a + 1, matches.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
    else if (e.key === 'Enter') {
      if (e.nativeEvent?.isComposing) return
      e.preventDefault()
      if (matches[active]) add(matches[active].name)
      else if (person(query)) add(person(query).name)
    }
    else if (e.key === 'Backspace' && !query && value.length) remove(value[value.length - 1])
    // Swallowed so an enclosing quick-add form doesn't also close on the same Esc.
    else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) }
  }

  const showList = open && matches.length > 0
  return (
    <div className="assignee-input assignee-input--stacked" ref={wrapRef}>
      <label className="task-form-date-label" htmlFor={`${id}-input`}>Assignees</label>
      {/* Clicking the box (not a token) puts the cursor in the search. */}
      <div className="assignee-input-field" onClick={e => { if (e.target === e.currentTarget) inputRef.current?.focus() }}>
        {value.map(name => (
          <span key={name} className="assignee-token">
            {name}
            <button type="button" className="assignee-token-x" onClick={() => remove(name)} aria-label={`Remove ${name}`}>×</button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={`${id}-input`}
          className="assignee-input-text"
          placeholder={value.length ? 'Add another…' : 'Type a name to pick a person…'}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={showList ? listId : undefined}
          aria-activedescendant={showList && matches[active] ? `${listId}-${active}` : undefined}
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
        <div className="assignee-suggest" role="status">
          <div className="assignee-suggest-empty">
            {options.some(o => value.includes(o.name) && o.name.toLowerCase().includes(query.trim().toLowerCase()))
              ? `“${query.trim()}” is already assigned.`
              : `No one called “${query.trim()}” — only people added to the task manager can be assigned.`}
          </div>
        </div>
      )}
      {showList && (
        <div className="assignee-suggest" role="listbox" id={listId} aria-label="People">
          {matches.map((o, i) => (
            <div
              key={o.name}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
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
