import { useState, useMemo, memo } from 'react'
import Link from 'next/link'
import { apiFetch } from '../lib/api-fetch'
import { DEFAULT_COLUMNS, labelForStatus } from '../lib/kanban-columns'
import { statusBlockedFor } from '../lib/roles'
import { needsHours, askHours } from '../lib/subtask-hours'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'
import { usePeekOpen, peekClick } from './TaskPeekModal'
import PersonLink from './PersonLink'

// My tasks as a board (`/my-tasks?layout=board`). Projects have their own columns, so
// the board uses the four phases My tasks already splits by (phaseOf in views/my-tasks.js);
// each card still shows its real status. Dropping a card on a phase sets that phase's
// base status through the task PUT route — the server's rules (blocklist, QA, designer,
// obsolete…) decide; a refusal puts the card back and shows why. Columns the viewer may
// not set are not drop targets (statusBlockedFor). Done = finished in the last 30 days.
export const BOARD_PHASES = [
  { key: 'todo', label: 'To do', status: 'todo' },
  { key: 'progress', label: 'In progress', status: 'in-progress' },
  { key: 'review', label: 'In review', status: 'in-review' },
  { key: 'done', label: 'Done', status: 'done' },
]
const PAGE = 30
const PRIORITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }

const keyOf = i => `${i.project}:${i.version || ''}:${i.id}`
// statusBlockedFor only needs story vs sub-task, and the assignees (QA self-Done rule).
const asTask = i => ({ parentId: i.isStory ? null : (i.story?.id || 'parent'), assignees: i.assignees })

function taskUrl(i) {
  return i.version
    ? `/api/projects/${i.project}/versions/${encodeURIComponent(i.version)}/tasks/${encodeURIComponent(i.id)}`
    : `/api/projects/${i.project}/tasks/${encodeURIComponent(i.id)}`
}
function href(i) {
  return `/projects/${i.project}/tasks?${i.version ? `version=${encodeURIComponent(i.version)}&` : ''}task=${encodeURIComponent(i.id)}`
}

const Card = memo(function Card({ item, project, today, showPeople, dueOf, onDragStart, dragging }) {
  const openTask = usePeekOpen()
  const col = (project?.columns || DEFAULT_COLUMNS).find(c => c.status === item.status)
  const id = item.seq != null ? (project?.prefix ? `${project.prefix}-${item.seq}` : `#${item.seq}`) : ''
  const due = dueOf(item.dueDate)
  const tone = item.status === 'done' || due == null ? '' : due < today ? ' my-due--late' : due <= today + 2 * 86400000 ? ' my-due--soon' : ''
  return (
    <li
      className={`my-card${dragging ? ' is-dragging' : ''}`}
      draggable
      onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', keyOf(item)); onDragStart(item) }}
    >
      <div className="my-card-top">
        <span className="my-status" style={{ '--status-color': col?.color || '#94a3b8' }}>{col?.label || labelForStatus(item.status)}</span>
        <span className={`task-kind task-kind--${item.isStory ? 'story' : 'sub'}`}>{item.isStory ? 'Story' : 'Sub-task'}</span>
      </div>
      <Link prefetch={false} href={href(item)} className="my-card-title" onClick={peekClick(openTask, { slug: item.project, version: item.version, id: item.id, prefix: project?.prefix })}>
        {id && <span className="my-id">{id}</span>} {item.title}
      </Link>
      {item.story && <div className="my-card-story" title={`Parent story: ${item.story.title}`}>↳ {item.story.title}</div>}
      {item.qaNote && <div className="card-qa-note" title={item.qaNote}>↩ QA: {item.qaNote}</div>}
      <div className="my-card-meta">
        <span className="my-project">{project?.name || item.project}</span>
        {item.priority && <span className={`my-priority my-priority--${item.priority}`}>{PRIORITY_LABEL[item.priority] || item.priority}</span>}
        {item.points != null && <span className="my-pts">{item.points} pt{item.points === 1 ? '' : 's'}</span>}
        {item.hours != null && <span className="my-pts">{item.hours}h</span>}
        {item.dueDate && <span className={`my-due${tone}`}>{new Date(due).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</span>}
      </div>
      {showPeople && item.assignees.length > 0 && (
        <div className="my-card-people">{item.assignees.map((n, k) => <span key={n}>{k > 0 && ', '}<PersonLink name={n} /></span>)}</div>
      )}
    </li>
  )
})

export default function MyTasksBoard({ open, done, projects, today, currentUser, showPeople, phaseOf, byDue, dueOf, onChanged }) {
  // Moves not yet confirmed by a reload: key → status. Cleared once fresh data arrives.
  const [moved, setMoved] = useState({})
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState('')
  const [error, setError] = useState('')
  const [limits, setLimits] = useState({})
  const blocked = useMemo(() => statusBlockedFor(currentUser), [currentUser])

  const columns = useMemo(() => {
    const out = Object.fromEntries(BOARD_PHASES.map(p => [p.key, []]))
    for (const i of [...open, ...done]) {
      const status = moved[keyOf(i)] ?? i.status
      out[phaseOf(status)]?.push(status === i.status ? i : { ...i, status })
    }
    for (const p of BOARD_PHASES) if (p.key !== 'done') out[p.key].sort(byDue)
    return out
  }, [open, done, moved, phaseOf, byDue])

  // Sub-tasks have no In review (lib/subtask-status.js).
  const canDrop = (phase, item) => !!item && phaseOf(moved[keyOf(item)] ?? item.status) !== phase.key && !blocked(phase.status, asTask(item))
    && !(phase.key === 'review' && !item.isStory)

  async function drop(phase) {
    const item = drag
    setDrag(null); setOver('')
    if (!canDrop(phase, item)) return
    if (needsPoints(phase.status, { parentId: item.isStory ? null : 'parent', points: item.points })) { setError(`“${item.title}”: ${POINTS_NEEDED}`); return }
    const patch = { status: phase.status }
    if (needsHours(phase.status, { ...asTask(item), hours: item.hours })) {
      const hours = askHours(item)
      if (hours === null) return
      patch.hours = hours
    }
    const k = keyOf(item)
    setError('')
    setMoved(m => ({ ...m, [k]: phase.status }))
    try {
      const res = await apiFetch(taskUrl(item), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      if (!res.ok) {
        const d = await res.json().catch(() => ({}))
        setError(`“${item.title}”: ${d.error || 'could not move it.'}`)
        setMoved(m => { const n = { ...m }; delete n[k]; return n })
        return
      }
      await onChanged()
    } catch {
      setError(`“${item.title}”: could not move it.`)
    }
    setMoved(m => { const n = { ...m }; delete n[k]; return n })
  }

  return (
    <>
      {error && (
        <div className="kanban-col-error my-board-error" role="alert">
          {error}
          <button type="button" className="qa-flash-close" onClick={() => setError('')} aria-label="Dismiss">✕</button>
        </div>
      )}
      <div className="my-board">
        {BOARD_PHASES.map(phase => {
          const list = columns[phase.key]
          const limit = limits[phase.key] || PAGE
          const target = drag && canDrop(phase, drag)
          return (
            <section
              key={phase.key}
              className={`my-board-col${target ? ' is-target' : ''}${over === phase.key && target ? ' is-over' : ''}${drag && !target ? ' is-closed' : ''}`}
              onDragOver={e => { if (target) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (over !== phase.key) setOver(phase.key) } }}
              onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOver('') }}
              onDrop={e => { e.preventDefault(); drop(phase) }}
            >
              <h2 className="my-group-head my-board-head">
                {phase.label}<span className="my-group-count">{list.length}</span>
                {phase.key === 'done' && <span className="my-board-note">last 30 days</span>}
              </h2>
              {list.length === 0 ? <div className="my-board-empty">{target ? 'Drop here' : phase.key === 'done' ? 'Nothing finished in the last 30 days.' : 'Nothing here.'}</div> : (
                <ul className="my-board-list" onDragEnd={() => { setDrag(null); setOver('') }}>
                  {list.slice(0, limit).map(i => (
                    <Card key={keyOf(i)} item={i} project={projects.get(i.project)} today={today} showPeople={showPeople} dueOf={dueOf} onDragStart={setDrag} dragging={drag && keyOf(drag) === keyOf(i)} />
                  ))}
                </ul>
              )}
              {list.length > limit && (
                <button type="button" className="btn-ghost btn-sm my-more" onClick={() => setLimits(l => ({ ...l, [phase.key]: limit + PAGE }))}>
                  Show {Math.min(PAGE, list.length - limit)} more ({list.length - limit} left)
                </button>
              )}
            </section>
          )
        })}
      </div>
    </>
  )
}
