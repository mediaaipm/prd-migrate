import { useMemo, useState } from 'react'
import { SUBTASK_STATUSES, subtaskColumns, subtaskStatus } from '../lib/subtask-status'
import { commentCount } from '../lib/task-comments'
import PersonLink from './PersonLink'

// The Sub-tasks view of the project board and the sprint board: every sub-task is a card
// of its own, in the four sub-task states, naming the story it belongs to. The board that
// mounts it owns the data, the filters and the rules — a drop or a status pick goes
// through that board's own move (permissions, hours, …), the same as from the drawer
// under a story card.
//
// items: [{ task, story, qaNote }] — filtered, in story order.
// hidden: Set of statuses whose column is left off (sprint settings); a column of open
// work still shows while something is in it.
const PAGE = 50
const PRIORITY_LABEL = { low: 'Low', high: 'High', critical: 'Crit' }

function shortDate(d) {
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// The switch above either board. value: 'stories' | 'subtasks'.
export function CardsSwitch({ value, onChange }) {
  return (
    <div className="kanban-view-toggle" role="group" aria-label="Cards on the board">
      {[['stories', 'Stories', 'One card per story, its sub-tasks folded under it'], ['subtasks', 'Sub-tasks', 'One card per sub-task']].map(([key, text, title]) => (
        <button key={key} type="button" className={`kanban-view-btn${value === key ? ' active' : ''}`} aria-pressed={value === key} title={title} onClick={() => onChange(key)}>{text}</button>
      ))}
    </div>
  )
}

export default function SubtaskBoard({ items, columns, label, filtering, canSet, statusAllowed, onMove, onOpen, onContextMenu, hidden }) {
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState('')
  const [limits, setLimits] = useState({})
  const cols = useMemo(() => subtaskColumns(columns), [columns])
  const groups = useMemo(() => {
    const out = Object.fromEntries(cols.map(c => [c.status, []]))
    for (const i of items) out[subtaskStatus(i.task.status)].push(i)
    return out
  }, [items, cols])

  const shownCols = cols.filter(c => !hidden?.has(c.status) || (c.status !== 'done' && c.status !== 'obsolete' && groups[c.status].length > 0))

  const canDrop = status => !!drag && subtaskStatus(drag.status) !== status && canSet(drag) && statusAllowed(status, drag)
  const endDrag = () => { setDrag(null); setOver('') }

  function drop(e, status) {
    e.preventDefault()
    const task = drag
    const ok = canDrop(status)
    endDrag()
    if (ok) onMove(task, status)
  }

  return (
    <div className="kanban-board-wrapper subtask-board-wrapper">
      <div className="subtask-board">
        {shownCols.map(col => {
          const list = groups[col.status]
          const limit = limits[col.status] || PAGE
          const target = canDrop(col.status)
          return (
            <section
              key={col.status}
              aria-label={`${col.label} sub-tasks`}
              className={`kanban-column${target && over === col.status ? ' kanban-column--drag-over' : ''}`}
              onDragOver={e => { if (target) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (over !== col.status) setOver(col.status) } }}
              onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOver('') }}
              onDrop={e => drop(e, col.status)}
            >
              <div className="kanban-column-header">
                <div className="kanban-column-title">
                  <span className="kanban-column-dot" style={{ background: col.color }} />
                  <span>{col.label}</span>
                  <span className="kanban-column-count" title={`${list.length} sub-task${list.length === 1 ? '' : 's'}`}>{list.length}</span>
                </div>
              </div>
              <div className="kanban-cards">
                {list.length === 0 && (
                  <div className={`kanban-empty${target ? ' kanban-empty--drop' : ''}`}>
                    {target ? `Drop to move to ${col.label}` : filtering ? 'No matching sub-tasks' : 'No sub-tasks'}
                  </div>
                )}
                {list.slice(0, limit).map(({ task, story, qaNote }) => {
                  const state = subtaskStatus(task.status)
                  const open = state === 'todo' || state === 'in-progress'
                  const editable = canSet(task)
                  const id = label(task)
                  const late = open && task.dueDate && new Date(task.dueDate) < new Date()
                  return (
                    <div
                      key={task.id}
                      className={`kanban-card subtask-card${drag?.id === task.id ? ' kanban-card--dragging' : ''}${editable ? '' : ' is-fixed'}`}
                      role="button"
                      tabIndex={0}
                      draggable={editable}
                      onClick={() => onOpen(task)}
                      onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(task) } }}
                      onContextMenu={onContextMenu && (e => onContextMenu(e, task))}
                      onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', task.id); setDrag(task) }}
                      onDragEnd={endDrag}
                    >
                      {story && (
                        <button type="button" className="subtask-card-story" title={`Open the story: ${story.title}`} onClick={e => { e.stopPropagation(); onOpen(story) }}>
                          <span aria-hidden="true">↳</span><span className="subtask-card-story-title">{story.title}</span>
                        </button>
                      )}
                      <div className="kanban-card-title">{id && <span className="subtask-row-id">{id}</span>} {task.title}</div>
                      {qaNote && open && <div className="card-qa-note" title={qaNote}>↩ QA: {qaNote}</div>}
                      <div className="kanban-card-meta">
                        {editable ? (
                          <select
                            className={`subtask-status subtask-status--${state}`}
                            value={state}
                            onClick={e => e.stopPropagation()}
                            onChange={e => onMove(task, e.target.value)}
                            aria-label={`Status of “${task.title}”`}
                          >
                            {SUBTASK_STATUSES.filter(s => s.status === state || statusAllowed(s.status, task)).map(s => <option key={s.status} value={s.status}>{s.label}</option>)}
                          </select>
                        ) : null}
                        {(task.hours || open) && (
                          <span className={`subtask-row-hours${task.hours ? '' : ' is-missing'}`} title={task.hours ? 'Hours' : 'No hours yet — needed before it can start or finish'}>{task.hours ? `${task.hours}h` : '– h'}</span>
                        )}
                        {PRIORITY_LABEL[task.priority] && <span className={`task-meta-chip kanban-prio kanban-prio--${task.priority}`}>{PRIORITY_LABEL[task.priority]}</span>}
                        {task.dueDate && <span className={`task-meta-chip${late ? ' task-due' : ''}`} title={late ? 'Overdue' : 'Due'}>{late ? '⚠ ' : ''}{shortDate(task.dueDate)}</span>}
                        {commentCount(task) > 0 && <span className="task-meta-chip" title="Comments">💬 {commentCount(task)}</span>}
                        {(task.assignees || []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean).map(a => (
                          <PersonLink key={a} name={a} title={a} className="kanban-assignee-avatar">{a.charAt(0).toUpperCase()}</PersonLink>
                        ))}
                      </div>
                    </div>
                  )
                })}
                {list.length > limit && (
                  <button type="button" className="kanban-quick-add-btn" onClick={() => setLimits(l => ({ ...l, [col.status]: limit + PAGE }))}>
                    Show {Math.min(PAGE, list.length - limit)} more ({list.length - limit} left)
                  </button>
                )}
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}
