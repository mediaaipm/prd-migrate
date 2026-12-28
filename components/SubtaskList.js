import { useEffect, useId, useRef } from 'react'
import { SUBTASK_STATUSES, subtaskStatus } from '../lib/subtask-status'

// The sub-tasks under a story card, on the project board and the sprint board. Rows
// are not draggable — only the story moves between columns (lib/subtask-status.js).
// Each row shows its status as one of four and, when the viewer may change it, lets
// them set it right there.
//
// items: [{ task, depth }] in tree order (depth 0 = direct child of the story).
// statusAllowed(status, task): states this viewer can't set are left out (the current one stays).
// open / onToggle: a drawer tucked under the card — the head (count + progress bar) is
// the toggle and the rows show only while open. Both boards keep one story open at a
// time (opening another closes the last). Leave `open` undefined for an always-open list.
// onAdd: "+ Add sub-task" at the foot of the open drawer.
// note: a short tag on the head (e.g. "1 match" while filtering).
export default function SubtaskList({ items, onOpen, onSetStatus, canSet, label, statusAllowed, open, onToggle, onAdd, note }) {
  const bodyId = useId()
  const ref = useRef(null)
  const toggleRef = useRef(null)
  const wasOpen = useRef(open)

  // Opening a drawer near the bottom of a column would hide what was just asked for.
  useEffect(() => {
    if (open && !wasOpen.current) ref.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    wasOpen.current = open
  }, [open])

  if (!items.length) return null
  // Obsolete sub-tasks are listed but not counted (lib/obsolete.js).
  const done = items.filter(i => i.task.status === 'done').length
  const counted = items.filter(i => i.task.status !== 'obsolete').length
  const drawer = open !== undefined
  const pct = counted ? Math.round((done / counted) * 100) : 0

  const rows = items.map(({ task, depth }) => {
    const state = subtaskStatus(task.status)
    const editable = canSet(task)
    const id = label ? label(task) : ''
    return (
      <div key={task.id} className={`subtask-row subtask-row--${state}`} style={{ '--depth': depth }}>
        <button type="button" className="subtask-row-title" onClick={() => onOpen(task)} title={`Open “${task.title}”`}>
          {id && <span className="subtask-row-id">{id}</span>}
          <span className="subtask-row-text">{task.title}</span>
        </button>
        {(task.hours || (state !== 'done' && state !== 'obsolete')) && (
          <span className={`subtask-row-hours${task.hours ? '' : ' is-missing'}`} title={task.hours ? 'Hours' : 'No hours yet — needed before it can start or finish'}>{task.hours ? `${task.hours}h` : '– h'}</span>
        )}
        {editable ? (
          <select
            className={`subtask-status subtask-status--${state}`}
            value={state}
            onChange={e => onSetStatus(task, e.target.value)}
            aria-label={`Status of “${task.title}”`}
          >
            {SUBTASK_STATUSES.filter(s => s.status === state || !statusAllowed || statusAllowed(s.status, task)).map(s => <option key={s.status} value={s.status}>{s.label}</option>)}
          </select>
        ) : (
          <span className={`subtask-status subtask-status--${state} subtask-status--static`}>
            {SUBTASK_STATUSES.find(s => s.status === state).label}
          </span>
        )}
      </div>
    )
  })

  return (
    <div
      ref={ref}
      className={`subtask-list${drawer ? ' subtask-list--drawer' : ''}${open ? ' is-open' : ''}`}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      // Esc folds an open drawer and hands focus back to its head. A <select> that
      // is open eats its own Esc, so this only fires once the picker is closed.
      onKeyDown={drawer && open ? e => {
        if (e.key !== 'Escape' || e.defaultPrevented) return
        e.stopPropagation()
        onToggle?.()
        toggleRef.current?.focus()
      } : undefined}
      draggable={false}
      onDragStart={e => { e.preventDefault(); e.stopPropagation() }}
    >
      {drawer ? (
        <button
          ref={toggleRef}
          type="button"
          className="subtask-list-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          title={open ? 'Hide sub-tasks (Esc)' : 'Show sub-tasks'}
        >
          <svg className="subtask-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="subtask-drawer-label">{items.length} sub-task{items.length === 1 ? '' : 's'}</span>
          {note && <span className="subtask-drawer-note">{note}</span>}
          <span className="subtask-drawer-bar" aria-hidden="true"><span style={{ '--pct': `${pct}%` }} className={pct === 100 ? 'is-full' : ''} /></span>
          <span className="subtask-list-count" aria-label={`${done} of ${counted} done`}>{done}/{counted}</span>
        </button>
      ) : (
        <div className="subtask-list-head">
          <span>Sub-tasks</span>
          <span className="subtask-list-count">{done}/{counted}</span>
        </div>
      )}
      {open !== false && (
        drawer ? (
          <div id={bodyId} className="subtask-drawer-body">
            {rows}
            {onAdd && <button type="button" className="subtask-drawer-add" onClick={onAdd}>+ Add sub-task</button>}
          </div>
        ) : rows
      )}
    </div>
  )
}
