import { useEffect, useState } from 'react'
import BoardColumnsModal from './BoardColumnsModal'

function slugify(label, existingStatuses) {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'col'
  const set = new Set(existingStatuses)
  if (!set.has(base)) return base
  let i = 2
  while (set.has(`${base}-${i}`)) i++
  return `${base}-${i}`
}

// Editing the project's status columns, shared by the Tasks board and the sprint board:
// the Board columns window and the dialog that asks where a deleted column's tasks go.
// The board owns the layout: `commit(next, moveTo)` saves it (and throws when a delete
// with `moveTo` fails). Super admin only — `canEdit`; the API refuses everyone else.
//
// Render `dialogs`; call `open()`, `add(label, color)`, `remove(status)`.
export function useColumnEditor({ canEdit, columns, tasks, commit, error, setError, onMoved }) {
  const [managing, setManaging] = useState(false)
  const [deleting, setDeleting] = useState(null)   // { status, label, count, to, busy, error }

  // Esc closes the delete dialog — not while a delete is in flight.
  const busy = !!deleting?.busy
  useEffect(() => {
    if (!deleting) return
    const onKey = e => { if (e.key === 'Escape' && !busy) setDeleting(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [!!deleting, busy]) // eslint-disable-line react-hooks/exhaustive-deps

  function add(label, color) {
    if (!canEdit) return
    commit([...columns, { status: slugify(label, columns.map(c => c.status)), label, color }])
  }

  // Deleting asks where the column's work goes: the server moves every task in it
  // (all versions, archived too) before dropping the column — sub-tasks snap onto
  // their own statuses. The count here is this board's only; the server's is total.
  function remove(status) {
    if (!canEdit) return
    if (columns.length <= 1) {
      setError('A board needs at least one column.')
      return
    }
    const col = columns.find(c => c.status === status)
    const others = columns.filter(c => c.status !== status)
    // QA columns (qa-…, review) default to In review — they hold work waiting on QA.
    const qaLike = /^qa-/.test(status) || status === 'review'
    const to = ((qaLike && others.find(c => c.status === 'in-review')) || others.find(c => c.status === 'todo') || others[0]).status
    setDeleting({ status, label: col?.label || status, count: (tasks || []).filter(t => t.status === status).length, to, busy: false, error: '' })
  }
  async function confirmRemove() {
    const d = deleting
    if (!d) return
    setDeleting({ ...d, busy: true, error: '' })
    try {
      await commit(columns.filter(c => c.status !== d.status), { [d.status]: d.to })
      setDeleting(null)
      onMoved?.()
    } catch (e) {
      setDeleting({ ...d, busy: false, error: e.message || 'Could not delete the column' })
    }
  }

  const dialogs = canEdit && (
    <>
      {managing && (
        <BoardColumnsModal
          columns={columns}
          error={error}
          paused={!!deleting}
          onCommit={commit}
          onAdd={add}
          onDelete={remove}
          onClose={() => setManaging(false)}
        />
      )}
      {deleting && (
        <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !deleting.busy) setDeleting(null) }}>
          <div className="kanban-modal" role="dialog" aria-modal="true" aria-label="Delete column">
            <div className="kanban-modal-header">
              <span>Delete “{deleting.label}”</span>
              <button className="kanban-modal-close" onClick={() => setDeleting(null)} disabled={deleting.busy} aria-label="Close">✕</button>
            </div>
            <div className="task-form">
              {deleting.error && <div className="kanban-col-error">{deleting.error}</div>}
              <p className="task-form-hint">Every story and task in this column — on this board {deleting.count ? `(${deleting.count} here)` : ''} and in every other version, archived ones too — moves to the column you pick. Tasks under a story take the closest of their own statuses.</p>
              <label className="task-form-date">
                <span className="task-form-date-label">Move its tasks to</span>
                <select className="form-input" value={deleting.to} onChange={e => setDeleting({ ...deleting, to: e.target.value })} disabled={deleting.busy}>
                  {columns.filter(c => c.status !== deleting.status).map(c => <option key={c.status} value={c.status}>{c.label}</option>)}
                </select>
              </label>
              <div className="sprint-modal-actions">
                <button className="btn-ghost" onClick={() => setDeleting(null)} disabled={deleting.busy}>Cancel</button>
                <button className="btn-primary" onClick={confirmRemove} disabled={deleting.busy}>{deleting.busy ? 'Moving…' : 'Move tasks and delete'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )

  return { open: () => setManaging(true), add, remove, dialogs }
}
