import { useEffect, useState } from 'react'
import { ChevronUp, ChevronDown, Trash2 } from 'lucide-react'
import { COL_COLORS } from '../lib/kanban-columns'
import { OBSOLETE } from '../lib/obsolete'

// Board → ⚙ Settings → Board columns (super admin). Every column in one list: rename,
// recolour, reorder, add, delete. Each change saves at once, for everyone — KanbanBoard
// owns the saving (`onCommit`) and the delete dialog that asks where the tasks go
// (`onDelete`); `paused` = that dialog is open, so Esc belongs to it.
export default function BoardColumnsModal({ columns, error, paused, onCommit, onAdd, onDelete, onClose }) {
  const [colorFor, setColorFor] = useState(null)
  const [label, setLabel] = useState('')

  useEffect(() => {
    if (paused) return
    const onKey = e => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [paused, onClose])

  const patch = (status, change) => onCommit(columns.map(c => (c.status === status ? { ...c, ...change } : c)))
  function move(i, by) {
    const next = columns.slice()
    const [col] = next.splice(i, 1)
    next.splice(i + by, 0, col)
    onCommit(next)
  }
  function rename(col, input) {
    const next = input.value.trim()
    if (!next) input.value = col.label
    else if (next !== col.label) patch(col.status, { label: next })
  }
  function add(e) {
    e.preventDefault()
    if (!label.trim()) return
    onAdd(label.trim(), COL_COLORS[columns.length % COL_COLORS.length])
    setLabel('')
  }

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="kanban-modal" role="dialog" aria-modal="true" aria-label="Board columns">
        <div className="kanban-modal-header">
          <span>Board columns</span>
          <button type="button" className="kanban-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="task-form">
          {error && <div className="kanban-col-error">{error}</div>}
          <p className="task-form-hint">Each column is a status. Changes save right away and apply to everyone in this project. Deleting a column removes its status and asks where its tasks go.</p>
          <ul className="board-cols">
            {columns.map((col, i) => (
              <li key={col.status} className="board-col-item">
                <div className="board-col-row">
                  <button type="button" className="board-col-color" style={{ background: col.color }} onClick={() => setColorFor(s => (s === col.status ? null : col.status))} aria-label={`Change the colour of ${col.label}`} aria-expanded={colorFor === col.status} title="Change colour" />
                  <input
                    key={col.label}
                    className="form-input"
                    defaultValue={col.label}
                    aria-label={`Name of ${col.label}`}
                    onBlur={e => rename(col, e.target)}
                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                  <button type="button" className="board-col-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move ${col.label} earlier`} title="Move earlier"><ChevronUp size={16} /></button>
                  <button type="button" className="board-col-btn" disabled={i === columns.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${col.label} later`} title="Move later"><ChevronDown size={16} /></button>
                  <button type="button" className="board-col-btn board-col-btn--danger" disabled={col.status === OBSOLETE || columns.length <= 1} onClick={() => onDelete(col.status)} aria-label={`Delete ${col.label}`} title={col.status === OBSOLETE ? 'Obsolete is on every board' : 'Delete column'}><Trash2 size={15} /></button>
                </div>
                {colorFor === col.status && (
                  <div className="board-col-colors">
                    {COL_COLORS.map(c => (
                      <button key={c} type="button" className={`kanban-col-color-swatch${col.color === c ? ' active' : ''}`} style={{ background: c }} onClick={() => { patch(col.status, { color: c }); setColorFor(null) }} aria-label={`Colour ${c}`} />
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <form className="board-col-row" onSubmit={add}>
            <input className="form-input" placeholder="New column name" value={label} onChange={e => setLabel(e.target.value)} aria-label="New column name" />
            <button type="submit" className="btn-primary" disabled={!label.trim()}>Add column</button>
          </form>
        </div>
      </div>
    </div>
  )
}
