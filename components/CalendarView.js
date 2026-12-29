import { useState, useEffect } from 'react'
import { apiFetch } from '../lib/api-fetch'
import AutoTextarea from './AutoTextarea'
import { isRetired } from '../lib/obsolete'
import { assigneesUrl } from '../lib/config-cache'
import { enqueue } from '../lib/submit-queue'
import { taskDraft, taskCreateBody } from '../lib/task-draft'
import { hasPerm, isSuperAdmin, canAddUnder } from '../lib/client-permissions'
import AssigneeInput from './AssigneeInput'
import SubmitButton from './SubmitButton'
import TaskContextMenu from './TaskContextMenu'
import TaskHistoryModal from './TaskHistoryModal'
import { useColumns, columnsWithTaskStatuses, labelForStatus } from '../lib/kanban-columns'
import { useTaskPeek } from './TaskPeekModal'
import { statusBlockedFor } from '../lib/roles'
import { statusOptions } from '../lib/subtask-status'
import { newHoursProblem } from '../lib/subtask-hours'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'

const PRIORITY_COLOR = { low: '#64748b', medium: '#f59e0b', high: '#dc2626', critical: '#9f1239' }
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
// A day cell shows this many tasks; the rest sit behind "+N more" (opens the day).
const CELL_MAX = 3
function blankForm(dueDate) {
  return { title: '', description: '', status: 'todo', priority: 'medium', assignees: [], startDate: '', dueDate: dueDate || '', hours: '' }
}

// `parentId` = the story a sub-task goes under (null for a story); `hideStatus` = the
// viewer's blocked-status check, so the picker lists only what they may set.
function DayTaskForm({ initial, onSave, onCancel, label, assignees, columns = [], parentId = null, hideStatus }) {
  const [form, setForm] = useState(initial)
  const [error, setError] = useState('')
  const f = (k) => e => { setError(''); setForm(p => ({ ...p, [k]: e.target.value })) }
  const options = statusOptions(columns, { parentId, status: initial.status }, hideStatus)
  // This form has no points field, so a story can't start past To Do (lib/story-points.js).
  function submit() {
    if (!form.title.trim()) return
    if (needsPoints(form.status, { parentId, points: null })) { setError(POINTS_NEEDED); return }
    const problem = parentId ? newHoursProblem(form.status, form.hours) : ''
    if (problem) { setError(problem); return }
    onSave(form)
  }

  return (
    <div className="task-form">
      <input className="form-input" placeholder="Task title *" aria-label="Task title" value={form.title} onChange={f('title')} autoFocus
        onKeyDown={e => { if (e.key === 'Enter') submit() }} />
      <AutoTextarea className="form-input task-desc-input" placeholder="Description (optional)" aria-label="Description" value={form.description} onChange={f('description')} minRows={3} maxHeight={0.5} />
      <div className="task-form-row">
        <select className="form-input" value={form.status} onChange={f('status')} aria-label="Status">
          {options.map(c => <option key={c.status} value={c.status}>{c.label}</option>)}
        </select>
        <select className="form-input" value={form.priority} onChange={f('priority')} aria-label="Priority">
          <option value="low">Low priority</option>
          <option value="medium">Medium priority</option>
          <option value="high">High priority</option>
          <option value="critical">Critical priority</option>
        </select>
      </div>
      {parentId && (
        <input className="form-input" type="number" inputMode="decimal" min="0" step="any" placeholder="Hours" aria-label="Hours" title="How long this sub-task takes — needed before it can start (0.5 = 30 minutes)"
          value={form.hours} onChange={f('hours')} onKeyDown={e => { if (e.key === 'Enter') submit() }} />
      )}
      <AssigneeInput value={form.assignees} options={assignees} onChange={next => setForm(p => ({ ...p, assignees: next }))} />
      <div className="task-form-row">
        <input className="form-input" type="date" title="Start date" aria-label="Start date" value={form.startDate} onChange={f('startDate')} />
        <input className="form-input" type="date" title="Due date" aria-label="Due date" value={form.dueDate} min={form.startDate || undefined} onChange={f('dueDate')} />
      </div>
      {error && <div className="kanban-col-error" role="alert">{error}</div>}
      <div className="sprint-modal-actions">
        <button className="btn-ghost" type="button" onClick={onCancel}>Cancel</button>
        <SubmitButton className="btn-primary" onClick={submit} disabled={!form.title.trim()}>
          {label || 'Save'}
        </SubmitButton>
      </div>
    </div>
  )
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function dueKey(task) {
  if (!task.dueDate) return null
  // Tasks store ISO or yyyy-mm-dd — normalize to yyyy-mm-dd local.
  const d = new Date(task.dueDate)
  if (isNaN(d)) return null
  return ymd(d)
}

// Clicking a task opens the shared task card (TaskPeekModal) — the same one the list,
// board and sprint board use. The day panel only lists the day and adds tasks to it.
export default function CalendarView({ tasks, apiBase, slug, version = null, taskPrefix = '', onRefresh, currentUser, onFiltersChange, undatedTotal }) {
  const [peek, openPeek] = useTaskPeek(onRefresh)
  const openTask = t => { setOpenDay(null); setEditId(null); setSubParent(null); openPeek({ slug, version, id: t.id, prefix: taskPrefix }) }
  const today = new Date()
  const savedColumns = useColumns(slug)
  const columns = columnsWithTaskStatuses(savedColumns, tasks)
  const [ctxMenu, setCtxMenu] = useState(null)   // { x, y, task }
  const [historyTask, setHistoryTask] = useState(null)
  const canCreate = hasPerm(currentUser, 'task:create')
  const canEdit = hasPerm(currentUser, 'task:update')
  const canDelete = isSuperAdmin(currentUser) // superadmin only, by policy
  const blockedForMe = statusBlockedFor(currentUser)
  const statusLabel = st => columns.find(c => c.status === st)?.label || labelForStatus(st) || st
  // Same ID the list shows: PREFIX-12 (or #12) for a story, the tree number (3.1) for a sub-task.
  const taskLabel = t => (!t.parentId && t.seq != null ? (taskPrefix ? `${taskPrefix}-${t.seq}` : `#${t.seq}`) : (t.number ? String(t.number) : ''))
  function handleTaskContextMenu(e, task) {
    if (!canEdit) return
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: e.clientX, y: e.clientY, task })
  }
  const [cursor, setCursor] = useState(new Date(today.getFullYear(), today.getMonth(), 1))
  const [openDay, setOpenDay] = useState(null)   // ymd string of day modal
  const [editId, setEditId] = useState(null)     // 'new' while the add form is open
  const [subParent, setSubParent] = useState(null) // parent task when adding a sub-task
  const [assignees, setAssignees] = useState([])

  useEffect(() => {
    apiFetch(assigneesUrl()).then(r => r.ok ? r.json() : []).then(setAssignees).catch(() => {})
  }, [])

  const boardTasks = (tasks || []).filter(t => !isRetired(t))
  const byDay = {}
  for (const t of boardTasks) {
    const k = dueKey(t)
    if (k) (byDay[k] = byDay[k] || []).push(t)
  }
  const unscheduled = boardTasks.filter(t => !t.dueDate)

  const year = cursor.getFullYear()
  const month = cursor.getMonth()
  const firstDow = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()

  // Server side (lib/task-page.js calendar mode): tasks due in the shown month, plus
  // undated open work (capped — `undatedTotal` is the full count).
  const ymdOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const winFrom = ymdOf(new Date(year, month, 1)), winTo = ymdOf(new Date(year, month + 1, 0))
  useEffect(() => {
    if (onFiltersChange) onFiltersChange({ cal: '1', dueFrom: winFrom, dueTo: winTo })
  }, [onFiltersChange, winFrom, winTo])

  const cells = []
  for (let i = 0; i < firstDow; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d))
  while (cells.length % 7 !== 0) cells.push(null)

  function closeForm() {
    setEditId(null)
    setSubParent(null)
  }

  function saveTask(form) {
    const draft = taskDraft({ ...form, parentId: subParent || null })
    enqueue({
      url: apiBase,
      method: 'POST',
      body: taskCreateBody(draft),
      label: `Add task “${draft.title}”`,
      optimistic: { entity: 'task', op: 'create', scope: apiBase, data: draft },
    })
    closeForm()
  }

  function deleteTask(id) {
    if (!confirm('Delete this task?')) return
    enqueue({
      url: `${apiBase}/${id}`,
      method: 'DELETE',
      label: 'Delete task',
      optimistic: { entity: 'task', op: 'delete', scope: apiBase, id },
    })
  }

  const todayKey = ymd(today)
  const openDayTasks = openDay ? (byDay[openDay] || []) : []
  function closeDay() { setOpenDay(null); closeForm() }
  // Esc closes the day panel.
  useEffect(() => {
    if (!openDay) return
    function onKey(e) {
      // The activity dialog / right-click menu on top handle their own Esc.
      if (e.key !== 'Escape' || e.defaultPrevented || historyTask || ctxMenu) return
      // Not while the add form is open — Esc there would throw away what was typed.
      if (editId === 'new') return
      setOpenDay(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [openDay, editId, historyTask, ctxMenu])
  const dayLabel = k => new Date(k + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
  const onKeyActivate = fn => e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() } }

  // Group children directly under their parent when both are due the same day;
  // children whose parent isn't in this day's list render as their own row.
  function orderDayTasks(list) {
    const ids = new Set(list.map(t => t.id))
    const childrenOf = {}
    for (const t of list) {
      if (t.parentId && ids.has(t.parentId)) (childrenOf[t.parentId] = childrenOf[t.parentId] || []).push(t)
    }
    const rows = []
    for (const t of list) {
      if (t.parentId && ids.has(t.parentId)) continue // emitted under its parent
      rows.push({ task: t, isChild: false })
      for (const c of (childrenOf[t.id] || [])) rows.push({ task: c, isChild: true })
    }
    return rows
  }

  return (
    <div className="cal-view">
      <div className="cal-toolbar">
        <h2 className="cal-title" aria-live="polite">{MONTHS[month]} {year}</h2>
        <div className="cal-nav" role="group" aria-label="Change month">
          <button type="button" className="btn-ghost" onClick={() => setCursor(new Date(year, month - 1, 1))} aria-label="Previous month" title="Previous month">‹</button>
          <button type="button" className="btn-ghost" onClick={() => setCursor(new Date(today.getFullYear(), today.getMonth(), 1))}
            disabled={year === today.getFullYear() && month === today.getMonth()}>Today</button>
          <button type="button" className="btn-ghost" onClick={() => setCursor(new Date(year, month + 1, 1))} aria-label="Next month" title="Next month">›</button>
        </div>
        <span className="cal-hint">By due date · click a day to see or add tasks</span>
      </div>

      <div className="cal-grid cal-grid--head" aria-hidden="true">
        {WEEKDAYS.map(w => <div key={w} className="cal-weekday">{w}</div>)}
      </div>
      <div className="cal-grid">
        {cells.map((date, i) => {
          if (!date) return <div key={`e${i}`} className="cal-cell cal-cell--empty" />
          const k = ymd(date)
          const items = byDay[k] || []
          const shown = items.length > CELL_MAX ? items.slice(0, CELL_MAX - 1) : items
          const hidden = items.length - shown.length
          const openThisDay = () => { setOpenDay(k); setEditId(null) }
          return (
            <div
              key={k}
              className={`cal-cell${k === todayKey ? ' cal-cell--today' : ''}${k < todayKey ? ' cal-cell--past' : ''}`}
              onClick={openThisDay}
              title="Click to see this day"
            >
              <button
                type="button"
                className="cal-cell-date"
                onClick={e => { e.stopPropagation(); openThisDay() }}
                aria-label={`${dayLabel(k)}${k === todayKey ? ' (today)' : ''} — ${items.length ? `${items.length} task${items.length === 1 ? '' : 's'} due` : 'nothing due'}`}
              >{date.getDate()}</button>
              <div className="cal-cell-items">
                {shown.map(t => (
                  <div
                    key={t.id}
                    className="cal-task"
                    role="button"
                    tabIndex={0}
                    onContextMenu={e => handleTaskContextMenu(e, t)}
                    onClick={e => { e.stopPropagation(); openTask(t) }}
                    onKeyDown={onKeyActivate(() => openTask(t))}
                    title={`${taskLabel(t) ? `${taskLabel(t)} · ` : ''}${t.title} — ${statusLabel(t.status || 'todo')}`}
                    style={{ borderLeftColor: PRIORITY_COLOR[t.priority] || 'var(--muted)' }}
                  >
                    {taskLabel(t) && <span className="cal-task-num">{taskLabel(t)}</span>}
                    <span className={`cal-task-title${t.status === 'done' ? ' cal-task-done' : ''}`}>{t.title}</span>
                  </div>
                ))}
                {hidden > 0 && (
                  <button type="button" className="cal-more" onClick={e => { e.stopPropagation(); openThisDay() }}>
                    +{hidden} more
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {unscheduled.length > 0 && (
        <div className="cal-unscheduled">
          <div className="cal-unscheduled-title">No due date ({undatedTotal > unscheduled.length ? `${unscheduled.length} of ${undatedTotal}` : unscheduled.length})</div>
          <div className="cal-unscheduled-list">
            {unscheduled.map(t => (
              <div
                key={t.id}
                className="cal-task cal-task--chip"
                role="button"
                tabIndex={0}
                onClick={() => openTask(t)}
                onKeyDown={onKeyActivate(() => openTask(t))}
                onContextMenu={e => handleTaskContextMenu(e, t)}
                title={`${t.title} — ${statusLabel(t.status || 'todo')}`}
                style={{ borderLeftColor: PRIORITY_COLOR[t.priority] || 'var(--muted)' }}
              >
                {taskLabel(t) && <span className="cal-task-num">{taskLabel(t)}</span>}
                {t.title}
              </div>
            ))}
          </div>
        </div>
      )}

      {openDay && (
        <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) closeDay() }}>
          <div className="kanban-modal cal-day-modal" role="dialog" aria-modal="true" aria-labelledby="cal-day-title">
            <div className="kanban-modal-header">
              <span id="cal-day-title">{dayLabel(openDay)}</span>
              <button type="button" className="kanban-modal-close" onClick={closeDay} aria-label="Close">✕</button>
            </div>
            <div className="cal-day-body">
              {editId === 'new' ? (
                <>
                  {subParent && (
                    <p className="task-form-hint cal-day-sub">
                      Sub-task of <strong>{boardTasks.find(x => x.id === subParent)?.title || 'task'}</strong>
                    </p>
                  )}
                  <DayTaskForm
                    initial={blankForm(openDay)}
                    onSave={saveTask}
                    onCancel={closeForm}
                    label={subParent ? 'Add sub-task' : 'Add task'}
                    assignees={assignees}
                    columns={columns}
                    parentId={subParent || null}
                    hideStatus={blockedForMe}
                  />
                </>
              ) : (
                <>
                  {openDayTasks.length === 0 ? (
                    <p className="cal-day-empty">Nothing is due this day.</p>
                  ) : (
                    <ul className="cal-day-list">
                      {orderDayTasks(openDayTasks).map(({ task: t, isChild }) => (
                        <li key={t.id} className={`cal-day-row${isChild ? ' cal-day-row--child' : ''}`} onContextMenu={e => handleTaskContextMenu(e, t)}
                          style={{ '--prio-color': PRIORITY_COLOR[t.priority] || 'var(--muted)' }}>
                          {isChild && <span className="cal-day-child-mark" aria-hidden="true">↳</span>}
                          {taskLabel(t) && <span className="cal-day-num">{taskLabel(t)}</span>}
                          <button type="button" className={`cal-day-title${t.status === 'done' ? ' cal-task-done' : ''}`} onClick={() => openTask(t)}>{t.title}</button>
                          <span className="cal-day-status">{statusLabel(t.status || 'todo')}</span>
                          {!isChild && canCreate && canAddUnder(currentUser, t) && (
                            <button type="button" className="btn-ghost cal-day-btn" title="Add a sub-task due this day" aria-label={`Add sub-task to ${t.title}`} onClick={() => { setSubParent(t.id); setEditId('new') }}>+ Sub-task</button>
                          )}
                          {canDelete && (
                            <button type="button" className="btn-ghost cal-day-btn cal-day-btn--danger" title="Delete task" aria-label={`Delete ${t.title}`} onClick={() => deleteTask(t.id)}>✕</button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {canCreate && canAddUnder(currentUser, null) && (
                    <button type="button" className="btn-primary cal-day-add" onClick={() => { setSubParent(null); setEditId('new') }}>+ Add task due this day</button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {peek}
      {ctxMenu && (
        <TaskContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          items={[{ label: 'View activity / history', icon: '🕑', onClick: () => setHistoryTask(ctxMenu.task) }]}
        />
      )}
      {historyTask && (
        <TaskHistoryModal
          apiBase={apiBase}
          task={historyTask}
          label={historyTask.number ? `#${historyTask.number}` : ''}
          onClose={() => setHistoryTask(null)}
        />
      )}
    </div>
  )
}
