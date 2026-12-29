import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { apiFetch } from '../lib/api-fetch'
import { useColumns, labelForStatus } from '../lib/kanban-columns'
import { statusBlockedFor } from '../lib/roles'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'
import { needsHours, hoursProblem, normalizeHours, hoursBlockers, hoursMissingMessage, HOURS_NEEDED, HOURS_KEEP, MAX_HOURS } from '../lib/subtask-hours'
import { reviewBlockers, subtasksOpenMessage } from '../lib/review-gate'
import { statusOptions, subtaskStatusDisplay } from '../lib/subtask-status'
import { USER_STORY_PARTS } from '../lib/user-story'
import { reworkNote } from '../lib/qa-note'
import { useEpics, epicMap, epicIdsOf } from '../lib/epics'
import { useCategories, categoryMap, effectiveCategory } from '../lib/categories'
import { withRev, assigneesUrl, accessUrl } from '../lib/config-cache'
import { scopeUserToProject } from '../lib/scoped-user'
import { hasPerm } from '../lib/client-permissions'
import { useSprintIndex, dateRange } from '../lib/sprints'
import PersonLink from './PersonLink'
import TaskForm from './TaskForm'
import SprintSelect from './SprintSelect'
import TaskHistoryModal from './TaskHistoryModal'
import MentionInput from './MentionInput'
import { parseMentions } from '../lib/task-comments'
import { useCurrentUser } from './AppShell'
import LinkText from './LinkText'
import MoreMenu from './MoreMenu'

// A task opened as a card, in place — My tasks, people pages, Insights, epics, backlog,
// Sprints → Plan and the Tasks list. Clicking a task never leaves the page; "Open in
// project ↗" is the way to the board. The card shows every field of the task, and:
//   - Edit (task:update in this project) swaps the facts for the full TaskForm;
//   - Sprint (stories, project:update or sprint:plan) adds / moves / removes it via the sprint API;
//   - status, acceptance and checklist ticks, comments and Archive write through the task PUT;
//   - `footer` adds page-specific buttons (the QA board's verdicts), `notice` an error
//     from that page. This is the only task card in the app — the Tasks list and board,
//     the sprint board, calendar and QA board open it too; never build another.
// Reads: the task with ?family=1 (slim ancestors + children, lib/task-family.js), the
// project's access (scoped permissions), labels, and the slim sprint list.
//
// Use through useTaskPeek():
//   const [peek, openTask] = useTaskPeek(onChanged)
//   <Link prefetch={false} href={href} onClick={peekClick(openTask, { slug, version, id })}>…</Link>
//   {peek}

function taskUrl(slug, version, id) {
  const base = version ? `/api/projects/${slug}/versions/${encodeURIComponent(version)}/tasks` : `/api/projects/${slug}/tasks`
  return id ? `${base}/${encodeURIComponent(id)}` : base
}

export function taskPageHref(slug, version, id) {
  return `/projects/${slug}/tasks?${version ? `version=${encodeURIComponent(version)}&` : ''}task=${encodeURIComponent(id)}`
}

function names(list) {
  return (Array.isArray(list) ? list : []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)
}

function fmtDate(v) {
  if (!v) return '—'
  const d = new Date(String(v).length === 10 ? `${v}T00:00:00` : v)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function ago(iso) {
  const t = Date.parse(iso || '')
  if (!t) return ''
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

// Full date + time, for the tooltip on a relative "3m ago".
function fmtStamp(iso) {
  const d = new Date(iso || '')
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const PRIORITY_LABEL = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' }

export default function TaskPeekModal({ slug, version = null, id, prefix = '', onClose, onChanged, footer = null, notice = '' }) {
  const me = useCurrentUser()
  const [currentId, setCurrentId] = useState(id)
  const [task, setTask] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [comment, setComment] = useState('')
  const [access, setAccess] = useState(null)
  const [labels, setLabels] = useState([])
  const [people, setPeople] = useState([])
  const columns = useColumns(slug)
  const categories = useCategories(slug)
  const { epics } = useEpics(slug)
  const sprintIdx = useSprintIndex(slug)
  const panelRef = useRef(null)
  const hoursRef = useRef(null)
  const hoursInFlight = useRef(undefined) // a value sent but not yet confirmed

  useEffect(() => { setCurrentId(id) }, [id])

  useEffect(() => {
    let live = true
    setTask(null); setError(''); setEditing(false)
    apiFetch(`${taskUrl(slug, version, currentId)}?family=1`)
      .then(async r => {
        if (!live) return
        if (r.ok) setTask(await r.json())
        else setError(r.status === 404 ? 'This task no longer exists.' : r.status === 403 ? "You don't have access to this task." : 'Could not load the task.')
      })
      .catch(() => { if (live) setError('Could not load the task.') })
    return () => { live = false }
  }, [slug, version, currentId])

  // Project-scoped permissions (Edit / Comment), labels — once per card.
  useEffect(() => {
    let live = true
    apiFetch(accessUrl(slug)).then(r => (r.ok ? r.json() : null)).then(a => { if (live) setAccess(a) }).catch(() => {})
    apiFetch(withRev(`/api/projects/${slug}/labels`, 'labels', slug)).then(r => (r.ok ? r.json() : [])).then(l => { if (live) setLabels(Array.isArray(l) ? l : []) }).catch(() => {})
    return () => { live = false }
  }, [slug])

  // The people list: the edit form's assignee picker and @mentions in comments
  // (browser-cached, lib/config-cache.js).
  useEffect(() => {
    if (!task || people.length) return
    apiFetch(assigneesUrl()).then(r => (r.ok ? r.json() : [])).then(a => setPeople(Array.isArray(a) ? a : [])).catch(() => {})
  }, [task, people.length])

  useEffect(() => {
    // Capture + stop: this card can sit on top of another modal (an epic), and Esc
    // should close only the top one. The activity log, when open, closes first.
    const onKey = e => {
      if (e.key !== 'Escape') return
      // A field in the page's footer (QA's rework note) handles its own Esc.
      if (e.target?.closest?.('[data-esc-own]')) return
      // An open @mention list closes first (MentionInput handles that Esc).
      if (panelRef.current?.querySelector('.mention-suggest')) return
      // So does an open ⋯ menu (Radix handles that Esc; it renders in a portal).
      if (document.querySelector('[role="menu"][data-state="open"]')) return
      e.preventDefault(); e.stopImmediatePropagation()
      if (showHistory) setShowHistory(false)
      else if (editing) setEditing(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, showHistory, editing])
  useEffect(() => { panelRef.current?.focus() }, [])

  const scoped = useMemo(() => scopeUserToProject(me, access), [me, access])
  const canEdit = !!access && hasPerm(scoped, 'task:update')

  const family = task?.family
  const ancestors = family?.ancestors || []
  const byId = useMemo(() => new Map(ancestors.map(t => [t.id, t])), [family])
  const kids = family?.children || []
  const parent = task?.parentId ? byId.get(task.parentId) : null
  // Ancestors run parent → root; the story is the last one (or the task itself).
  const storyId = task ? (task.parentId ? (ancestors[ancestors.length - 1]?.id || null) : task.id) : null
  const qaBack = task ? reworkNote(task, pid => byId.get(pid)) : null

  async function put(patch) {
    setSaving(true); setError('')
    try {
      const res = await apiFetch(taskUrl(slug, version, currentId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setError(d.error || 'Could not save.'); return false }
      // The PUT answers with the task alone — keep the relatives already loaded.
      setTask(t => (d && d.id ? { ...d, family: t?.family } : { ...t, ...patch }))
      onChanged?.()
      return true
    } catch {
      setError('Could not save.')
      return false
    } finally {
      setSaving(false)
    }
  }

  // Saved on Enter / leaving the field. Doesn't lock the card: the next click is usually
  // the status picker, which sends the value along if this is still on its way.
  async function saveHours(el) {
    const raw = el.value
    const next = normalizeHours(raw)
    if (raw.trim() !== '' && next === task.hours) return
    if (raw.trim() === '' && task.hours == null && !el.validity?.badInput) return
    // Emptied: fine until it has started.
    const emptied = raw.trim() === '' && !el.validity?.badInput
    const problem = !emptied ? hoursProblem(raw) : needsHours(task.status, { ...task, hours: null }) ? HOURS_KEEP : ''
    if (problem) { setError(problem); if (task.hours != null) el.value = task.hours; return }
    if (hoursInFlight.current === next) return
    setError('')
    hoursInFlight.current = next
    const forId = currentId
    try {
      const res = await apiFetch(taskUrl(slug, version, forId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hours: next }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setError(d.error || 'Could not save the hours.'); return }
      setTask(t => (t && t.id === forId ? { ...t, hours: d.hours, updatedAt: d.updatedAt } : t))
      onChanged?.()
    } catch {
      setError('Could not save the hours.')
    } finally {
      if (hoursInFlight.current === next) hoursInFlight.current = undefined
    }
  }

  function changeStatus(status) {
    if (needsPoints(status, task)) { setError(POINTS_NEEDED); return }
    const open = reviewBlockers(status, task, kids)
    if (open.length) { setError(subtasksOpenMessage(open)); return }
    const missing = hoursBlockers(status, task, kids)
    if (missing.length) { setError(hoursMissingMessage(missing)); return }
    // What the field says now — typed but unsaved, or still on its way — goes along.
    const hours = normalizeHours(hoursRef.current?.value) ?? task.hours
    if (needsHours(status, { ...task, hours })) { setError(HOURS_NEEDED); hoursRef.current?.focus(); return }
    put(task.parentId && hours != null && hours !== task.hours ? { status, hours } : { status })
  }

  function tick(field, itemId) {
    const next = (task[field] || []).map(a => (a.id === itemId ? { ...a, done: !a.done } : a))
    put({ [field]: next })
  }

  async function saveEdit(form) {
    const ok = await put({
      title: form.title,
      description: form.description,
      status: form.status,
      priority: form.priority,
      category: form.category || null,
      assignees: form.assignees || [],
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      numberOverride: form.numberOverride || null,
      points: form.points === '' || form.points == null ? null : Number(form.points),
      ...(task.parentId && 'hours' in form ? { hours: form.hours === '' || form.hours == null ? null : Number(form.hours) } : {}),
      labelIds: form.labelIds || [],
      ...(task.parentId ? {} : { epicIds: Array.isArray(form.epicIds) ? form.epicIds : [] }),
      ...('userStory' in form ? { userStory: form.userStory } : {}),
      ...('acceptance' in form ? { acceptance: form.acceptance } : {}),
    })
    if (ok) setEditing(false)
  }

  async function postComment() {
    const text = comment.trim()
    if (!text) return
    const prev = Array.isArray(task.updates) ? task.updates : []
    const ok = await put({ updates: [...prev, { id: `upd-${Date.now()}`, text: text.slice(0, 5000), author: me?.name || null, mentions: parseMentions(text, people), createdAt: new Date().toISOString() }] })
    if (ok) setComment('')
  }

  // Archived, not deleted: it leaves every list and can be restored from the Tasks
  // page's Archived section.
  async function archive() {
    if (saving) return // another save is still on its way
    if (!window.confirm(`Archive “${task.title}”?`)) return
    if (await put({ archived: true, archivedAt: new Date().toISOString() })) onClose()
  }

  const idLabel = task
    ? (task.seq != null ? (prefix ? `${prefix}-${task.seq}` : `#${task.seq}`) : (task.number ? `#${task.number}` : ''))
    : ''
  const options = task ? statusOptions(columns, task, statusBlockedFor(scoped)) : []
  const hasStatus = task && options.some(o => o.status === task.status)
  const us = task?.userStory
  const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : []
  const checklist = Array.isArray(task?.checklist) ? task.checklist : []
  const comments = Array.isArray(task?.updates) ? task.updates : []
  const assigned = names(task?.assignees)
  // The same people who may move a sub-task may set its hours.
  const canSetHours = !!task?.parentId && !task.archived && (canEdit || assigned.includes(me?.name))
  const labelById = useMemo(() => Object.fromEntries(labels.map(l => [l.id, l])), [labels])
  const taskLabels = (task?.labelIds || []).map(lid => labelById[lid]).filter(Boolean)
  const epicById = useMemo(() => epicMap(epics), [epics])
  const storyEpics = task && !task.parentId ? epicIdsOf(task).map(e => epicById[e]).filter(Boolean) : []
  const catId = task ? effectiveCategory(task, Object.fromEntries([...ancestors.map(a => [a.id, a]), [task.id, task]])) : null
  const cat = catId ? categoryMap(categories)[catId] : null
  const sprint = storyId ? sprintIdx.byStory[storyId] : null
  const canSprint = !!task && !task.parentId && sprintIdx.canPlan && !task.archived

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="kanban-modal qa-modal peek-modal" role="dialog" aria-modal="true" aria-label={task?.title || 'Task'} tabIndex={-1} ref={panelRef}>
        <div className="kanban-modal-header qa-modal-head">
          <div className="qa-card-title">
            {idLabel && <span className="qa-card-id">{idLabel}</span>}
            <span className="qa-modal-title">{editing ? 'Edit task' : task ? task.title : error ? 'Task' : 'Loading…'}</span>
          </div>
          <button className="kanban-modal-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
        </div>

        <div className="qa-modal-body">
          {!task && !error && <span className="skeleton sprint-skeleton" />}
          {task && editing && (
            <TaskForm
              isSubtask={!!task.parentId}
              editing
              initial={{
                title: task.title,
                description: task.description || '',
                status: task.status,
                priority: task.priority || 'medium',
                category: task.category || '',
                assignees: assigned,
                startDate: task.startDate || '',
                dueDate: task.dueDate || '',
                numberOverride: task.numberOverride || '',
                points: task.points == null ? '' : String(task.points),
                hours: task.hours == null ? '' : String(task.hours),
                labelIds: Array.isArray(task.labelIds) ? task.labelIds : [],
                epicIds: epicIdsOf(task),
                userStory: task.userStory || null,
                acceptance,
              }}
              onSave={saveEdit}
              onCancel={() => setEditing(false)}
              label="Save"
              assignees={people}
              columns={columns}
              categories={categories}
              inheritedCategory={task.category ? '' : (catId || '')}
              labels={labels}
              epics={epics}
              showEpic={!task.parentId}
            />
          )}
          {task && !editing && (
            <>
              {parent && (
                <button type="button" className="peek-crumb" onClick={() => setCurrentId(parent.id)} title="Open the story">
                  ↳ Story: <strong>{parent.title}</strong>
                </button>
              )}

              {task.archived && <div className="peek-note">This task is archived.</div>}

              {qaBack && task.status !== 'done' && (
                <div className="task-qa-banner task-qa-banner--rework" role="status">
                  <strong>{qaBack.fromStory ? `Story “${qaBack.storyTitle}” sent back from QA` : 'Sent back from QA'}{qaBack.rounds > 1 ? ` (round ${qaBack.rounds})` : ''}</strong>
                  <span>{qaBack.note}</span>
                  {qaBack.by && <span className="task-qa-banner-meta">{qaBack.by}{qaBack.at ? ` · ${ago(qaBack.at)}` : ''}</span>}
                </div>
              )}

              {/* Most-used first: what state it is in and how big, then when, then who. */}
              <dl className="peek-facts">
                <div>
                  <dt>Status</dt>
                  <dd>
                    <select
                      className="form-input peek-status"
                      value={task.status}
                      disabled={saving}
                      onChange={e => changeStatus(e.target.value)}
                      aria-label="Status"
                    >
                      {!hasStatus && <option value={task.status}>{labelForStatus(task.status)}</option>}
                      {options.map(o => <option key={o.status} value={o.status}>{o.label}</option>)}
                    </select>
                  </dd>
                </div>
                <div><dt>Priority</dt><dd>{PRIORITY_LABEL[task.priority] || task.priority || '—'}</dd></div>
                <div><dt>Points</dt><dd>{task.points != null && task.points !== '' ? task.points : <span className="peek-muted">Unestimated</span>}</dd></div>
                <div>
                  <dt>Hours</dt>
                  <dd>
                    {canSetHours ? (
                      <input
                        key={`${task.id}:${task.hours ?? ''}`}
                        ref={hoursRef}
                        className="form-input peek-hours"
                        type="number"
                        inputMode="decimal"
                        min="0"
                        max={MAX_HOURS}
                        step="any"
                        placeholder="To start"
                        defaultValue={task.hours ?? ''}
                        aria-label="Hours"
                        title="How long this sub-task takes (0.5 = 30 minutes)"
                        onBlur={e => saveHours(e.currentTarget)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); saveHours(e.currentTarget) } }}
                      />
                    ) : task.parentId
                      ? (task.hours ? `${task.hours}h` : <span className="peek-muted">Not set</span>)
                      : (family?.hours ? <span title="Total of its sub-tasks">{family.hours}h</span> : '—')}
                  </dd>
                </div>
                <div>
                  <dt>Sprint</dt>
                  <dd>
                    {canSprint
                      ? <SprintSelect slug={slug} storyId={task.id} index={sprintIdx} className="form-input peek-status" onDone={() => onChanged?.()} />
                      : sprint ? <span title={dateRange(sprint)}>{sprint.name}{sprint.status === 'active' ? ' (active)' : ''}</span>
                      : '—'}
                  </dd>
                </div>
                <div><dt>Start</dt><dd>{fmtDate(task.startDate)}</dd></div>
                <div><dt>Due</dt><dd>{fmtDate(task.dueDate)}</dd></div>
                <div><dt>Type</dt><dd>{task.parentId ? 'Sub-task' : 'Story'}</dd></div>
                <div><dt>Version</dt><dd>{version ? `v${version}` : '—'}</dd></div>
                {categories.length > 0 && <div><dt>Category</dt><dd>{cat ? cat.name : '—'}{cat && !task.category ? <span className="peek-muted"> (inherited)</span> : ''}</dd></div>}
                {(task.carryOver || 0) > 0 && <div><dt>Carried over</dt><dd>↻ {task.carryOver}×</dd></div>}
                {task.qa?.state && (
                  <div className="peek-facts-wide">
                    <dt>QA</dt>
                    <dd>
                      {task.qa.state === 'passed' ? 'Passed' : task.qa.state === 'rework' ? 'Sent back' : task.qa.devPass ? 'In review · passed on dev' : 'In review'}
                      {task.qa.rounds ? ` · ${task.qa.rounds} rework round${task.qa.rounds === 1 ? '' : 's'}` : ''}
                      {task.qa.state === 'review' && task.qa.submittedAt ? <span className="peek-muted"> · handed over {ago(task.qa.submittedAt)}{task.qa.submittedBy ? ` by ${task.qa.submittedBy}` : ''}</span> : null}
                    </dd>
                  </div>
                )}
                <div className="peek-facts-half">
                  <dt>Assignees</dt>
                  <dd>{assigned.length ? assigned.map((n, i) => <span key={n}>{i > 0 && ', '}<PersonLink name={n} /></span>) : <span className="peek-muted">Unassigned</span>}</dd>
                </div>
                <div>
                  <dt>Assigned by</dt>
                  <dd>{task.assignedBy ? <PersonLink name={task.assignedBy} /> : '—'}</dd>
                </div>
                <div><dt>Created</dt><dd title={fmtStamp(task.createdAt)}>{fmtDate(task.createdAt)}</dd></div>
                <div className="peek-facts-half">
                  <dt>Team</dt>
                  <dd>{taskLabels.length ? taskLabels.map(l => <span key={l.id} className="peek-chip" style={{ '--status-color': l.color || '#94a3b8' }}>{l.name}</span>) : '—'}</dd>
                </div>
                {!task.parentId && (
                  <div className="peek-facts-half">
                    <dt>Epics</dt>
                    <dd>{storyEpics.length ? storyEpics.map(e => <span key={e.id} className="peek-chip" style={{ '--status-color': e.color || '#6366f1' }}>{e.name}</span>) : '—'}</dd>
                  </div>
                )}
                {task.updatedAt && <div><dt>Updated</dt><dd title={fmtStamp(task.updatedAt)}>{ago(task.updatedAt) || fmtDate(task.updatedAt)}</dd></div>}
                {task.completedAt && <div><dt>Done</dt><dd>{fmtDate(task.completedAt)}</dd></div>}
              </dl>

              {!task.parentId && us && USER_STORY_PARTS.some(p => us[p.key]) && (
                <section className="qa-modal-sec">
                  <h3>User story</h3>
                  <p className="qa-card-story">
                    {USER_STORY_PARTS.filter(p => us[p.key]).map((p, i) => (
                      <span key={p.key}>{i > 0 ? ', ' : ''}<strong>{p.label}</strong> {us[p.key]}</span>
                    ))}
                  </p>
                </section>
              )}

              <section className="qa-modal-sec">
                <h3>Description</h3>
                {task.description ? <p className="qa-modal-desc"><LinkText text={task.description} /></p> : <p className="qa-modal-empty">No description.</p>}
              </section>

              {acceptance.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Acceptance criteria <span className="qa-modal-count">{acceptance.filter(a => a.done).length}/{acceptance.length} met</span></h3>
                  <ul className="qa-modal-ac">
                    {acceptance.map(a => (
                      <li key={a.id}>
                        <label className={a.done ? 'is-met' : ''}>
                          <input type="checkbox" checked={!!a.done} disabled={saving} onChange={() => tick('acceptance', a.id)} />
                          <span>{a.text}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {checklist.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Checklist <span className="qa-modal-count">{checklist.filter(c => c.done).length}/{checklist.length} done</span></h3>
                  <ul className="qa-modal-ac">
                    {checklist.map(c => (
                      <li key={c.id}>
                        <label className={c.done ? 'is-met' : ''}>
                          <input type="checkbox" checked={!!c.done} disabled={saving} onChange={() => tick('checklist', c.id)} />
                          <span>{c.text}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {kids.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Sub-tasks <span className="qa-modal-count">{kids.filter(k => k.status === 'done').length}/{kids.filter(k => k.status !== 'obsolete').length} done</span></h3>
                  <ul className="qa-modal-subs">
                    {kids.map(k => (
                      <li key={k.id} className={k.status === 'done' || k.status === 'obsolete' ? 'is-done' : ''}>
                        {(() => { const st = subtaskStatusDisplay(k.status, columns); return <span className={`qa-modal-sub-status qa-modal-sub-status--${st.tone}`}>{st.label}</span> })()}
                        <button type="button" className="qa-modal-sub-title peek-sub-link" onClick={() => setCurrentId(k.id)}>{k.title}</button>
                        <span className="qa-modal-sub-who">{k.hours ? `${k.hours}h` : k.status === 'done' || k.status === 'obsolete' ? '' : 'no hours'}</span>
                        {names(k.assignees).length > 0 && <span className="qa-modal-sub-who">{names(k.assignees).join(', ')}</span>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {Array.isArray(task.qa?.log) && task.qa.log.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>QA history</h3>
                  <ul className="qa-modal-log">
                    {[...task.qa.log].reverse().map((l, i) => (
                      <li key={i}>
                        <div className="qa-modal-log-head">
                          <span className={`qa-modal-verdict qa-modal-verdict--${l.verdict}`}>{l.verdict === 'pass' ? 'Passed' : l.verdict === 'dev-pass' ? 'Passed on dev' : 'Sent back'}</span>
                          {' '}by <strong>{l.by ? <PersonLink name={l.by} /> : 'Someone'}</strong>
                          {ago(l.at) && <span title={fmtStamp(l.at)}> · {ago(l.at)}</span>}
                        </div>
                        {l.note && <div className="qa-modal-log-text"><LinkText text={l.note} /></div>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="qa-modal-sec">
                <h3>Comments <span className="qa-modal-count">{comments.length}</span></h3>
                {comments.length > 0 ? (
                  <ul className="qa-modal-log">
                    {comments.map((c, i) => (
                      <li key={c.id || i}>
                        <div className="qa-modal-log-head">
                          <strong>{c.author ? <PersonLink name={c.author} /> : 'Someone'}</strong>
                          {ago(c.createdAt) && <span title={fmtStamp(c.createdAt)}> · {ago(c.createdAt)}</span>}
                        </div>
                        <div className="qa-modal-log-text"><LinkText text={c.text} /></div>
                      </li>
                    ))}
                  </ul>
                ) : <p className="qa-modal-empty">No comments yet.</p>}
                {/* The thread is a shared surface: anyone who can open the card may add to
                    it (the task PUT's sharedOnly rule) — not just task editors. */}
                {access && (
                  <>
                    <div className="peek-comment">
                      <MentionInput
                        multiline
                        className="form-input"
                        placeholder="Write a comment… use @name to mention"
                        aria-label="Write a comment"
                        value={comment}
                        people={people}
                        onChange={setComment}
                        onSubmit={postComment}
                      />
                      <button className="btn-primary" onClick={postComment} disabled={saving || !comment.trim()}>{saving && comment.trim() ? 'Posting…' : 'Comment'}</button>
                    </div>
                    <span className="peek-comment-hint">Enter to post · Shift+Enter for a new line · @ to mention</span>
                  </>
                )}
              </section>
            </>
          )}
        </div>

        {(error || notice) && <div className="kanban-col-error qa-modal-error">{error || notice}</div>}
        {!editing && (
          <div className="qa-modal-foot">
            <Link prefetch={false} href={taskPageHref(slug, version, currentId)} className="sprint-edit-full">Open in project ↗</Link>
            {/* Secondary actions live in ⋯ so the footer stays one row on a phone. */}
            <MoreMenu
              label="More task actions"
              items={[
                { label: 'Activity log', onClick: () => setShowHistory(true), hidden: !task },
                { label: 'Archive task…', onClick: archive, danger: true, hidden: !(task && canEdit && !task.archived) },
              ]}
            />
            {task && canEdit && <button className={footer && currentId === id ? 'btn-ghost' : 'btn-primary'} onClick={() => setEditing(true)}>Edit</button>}
            {footer && currentId === id ? footer : <button className="btn-ghost peek-close" onClick={onClose}>Close</button>}
          </div>
        )}
      </div>
      {showHistory && task && (
        <TaskHistoryModal apiBase={taskUrl(slug, version)} task={task} label={idLabel} columns={columns} onClose={() => setShowHistory(false)} />
      )}
    </div>
  )
}

// A page that renders {peek} also provides openTask here, so rows deep in the tree
// (my-tasks Row, Insights TaskLine, epic story rows) can open the card without props.
export const PeekContext = createContext(null)
export function usePeekOpen() { return useContext(PeekContext) }

// One modal per page. openTask({ slug, version, id, prefix }) shows it.
export function useTaskPeek(onChanged) {
  const [target, setTarget] = useState(null)
  const close = useCallback(() => setTarget(null), [])
  const el = target ? (
    <TaskPeekModal
      key={`${target.slug}:${target.version || ''}:${target.id}`}
      slug={target.slug}
      version={target.version || null}
      id={target.id}
      prefix={target.prefix || ''}
      onClose={close}
      onChanged={onChanged}
    />
  ) : null
  return [el, setTarget]
}

// onClick for a <Link> to a task: a plain click opens the card here; Cmd/Ctrl/Shift/
// middle click keep the link's normal behaviour (new tab / window).
export function peekClick(openTask, target) {
  return e => {
    if (!openTask || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    openTask(target)
  }
}
