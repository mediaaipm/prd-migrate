import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { apiFetch } from '../lib/api-fetch'
import { useColumns, labelForStatus } from '../lib/kanban-columns'
import { statusOptions, subtaskStatusLabel } from '../lib/subtask-status'
import { USER_STORY_PARTS } from '../lib/user-story'
import { reworkNote } from '../lib/qa-note'
import PersonLink from './PersonLink'

// A task opened as a card, in place — My tasks, people pages, Insights, epics, backlog.
// Clicking a task in a list never leaves the page; "Open in project ↗" is the way to
// the board. Reads the task route + its list (for the story crumb, sub-tasks and the
// QA note a sub-task inherits). Writes: status (server decides who may — assignees,
// within the project ACL; editors anything) and acceptance ticks (card access).
//
// Use through useTaskPeek():
//   const [peek, openTask] = useTaskPeek(onChanged)
//   <Link href={href} onClick={peekClick(openTask, { slug, version, id })}>…</Link>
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

export default function TaskPeekModal({ slug, version = null, id, prefix = '', onClose, onChanged }) {
  const [currentId, setCurrentId] = useState(id)
  const [task, setTask] = useState(null)
  const [list, setList] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const columns = useColumns(slug)
  const panelRef = useRef(null)

  useEffect(() => { setCurrentId(id) }, [id])

  const loadList = useCallback(() => {
    apiFetch(taskUrl(slug, version)).then(r => (r.ok ? r.json() : null)).then(d => { if (Array.isArray(d)) setList(d) }).catch(() => {})
  }, [slug, version])

  useEffect(() => { loadList() }, [loadList])

  useEffect(() => {
    let live = true
    setTask(null); setError('')
    apiFetch(taskUrl(slug, version, currentId))
      .then(async r => {
        if (!live) return
        if (r.ok) setTask(await r.json())
        else setError(r.status === 404 ? 'This task no longer exists.' : r.status === 403 ? "You don't have access to this task." : 'Could not load the task.')
      })
      .catch(() => { if (live) setError('Could not load the task.') })
    return () => { live = false }
  }, [slug, version, currentId])

  useEffect(() => {
    // Capture + stop: this card can sit on top of another modal (an epic), and Esc
    // should close only the top one.
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); onClose() } }
    window.addEventListener('keydown', onKey, true)
    panelRef.current?.focus()
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const byId = useMemo(() => new Map((list || []).map(t => [t.id, t])), [list])
  const kids = useMemo(() => (list || []).filter(t => t.parentId === currentId && !t.archived), [list, currentId])
  const parent = task?.parentId ? byId.get(task.parentId) : null
  // The list copy of an ancestor carries its status/qa; the task itself is the fresh read.
  const qaBack = task ? reworkNote(task, pid => byId.get(pid)) : null

  async function put(patch) {
    setSaving(true); setError('')
    try {
      const res = await apiFetch(taskUrl(slug, version, currentId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setError(d.error || 'Could not save.'); return false }
      setTask(d && d.id ? d : t => ({ ...t, ...patch }))
      loadList()
      onChanged?.()
      return true
    } catch {
      setError('Could not save.')
      return false
    } finally {
      setSaving(false)
    }
  }

  function tick(acId) {
    const next = (task.acceptance || []).map(a => (a.id === acId ? { ...a, done: !a.done } : a))
    put({ acceptance: next })
  }

  const idLabel = task
    ? (!task.parentId && task.seq != null ? (prefix ? `${prefix}-${task.seq}` : `#${task.seq}`) : (task.number ? `#${task.number}` : ''))
    : ''
  const options = task ? statusOptions(columns, task) : []
  const hasStatus = task && options.some(o => o.status === task.status)
  const us = task?.userStory
  const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : []
  const comments = Array.isArray(task?.updates) ? task.updates : []
  const attachments = (task?.attachments || []).filter(a => a && a.url)
  const people = names(task?.assignees)

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="kanban-modal qa-modal" role="dialog" aria-modal="true" aria-label={task?.title || 'Task'} tabIndex={-1} ref={panelRef}>
        <div className="kanban-modal-header qa-modal-head">
          <div className="qa-card-title">
            {idLabel && <span className="qa-card-id">{idLabel}</span>}
            <span className="qa-modal-title">{task ? task.title : error ? 'Task' : 'Loading…'}</span>
          </div>
          <button className="kanban-modal-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
        </div>

        <div className="qa-modal-body">
          {!task && !error && <span className="skeleton sprint-skeleton" />}
          {task && (
            <>
              {parent && (
                <button type="button" className="peek-crumb" onClick={() => setCurrentId(parent.id)} title="Open the story">
                  ↳ Story: <strong>{parent.title}</strong>
                </button>
              )}

              {qaBack && task.status !== 'done' && (
                <div className="task-qa-banner task-qa-banner--rework" role="status">
                  <strong>{qaBack.fromStory ? `Story “${qaBack.storyTitle}” sent back from QA` : 'Sent back from QA'}{qaBack.rounds > 1 ? ` (round ${qaBack.rounds})` : ''}</strong>
                  <span>{qaBack.note}</span>
                  {qaBack.by && <span className="task-qa-banner-meta">{qaBack.by}{qaBack.at ? ` · ${ago(qaBack.at)}` : ''}</span>}
                </div>
              )}

              <dl className="peek-facts">
                <div>
                  <dt>Status</dt>
                  <dd>
                    <select
                      className="form-input peek-status"
                      value={task.status}
                      disabled={saving}
                      onChange={e => put({ status: e.target.value })}
                      aria-label="Status"
                    >
                      {!hasStatus && <option value={task.status}>{labelForStatus(task.status)}</option>}
                      {options.map(o => <option key={o.status} value={o.status}>{o.label}</option>)}
                    </select>
                  </dd>
                </div>
                <div><dt>Type</dt><dd>{task.parentId ? 'Sub-task' : 'Story'}</dd></div>
                <div><dt>Priority</dt><dd className="peek-cap">{task.priority || '—'}</dd></div>
                {task.points != null && <div><dt>Points</dt><dd>{task.points}</dd></div>}
                <div><dt>Start</dt><dd>{fmtDate(task.startDate)}</dd></div>
                <div><dt>Due</dt><dd>{fmtDate(task.dueDate)}</dd></div>
                <div className="peek-facts-wide">
                  <dt>Assignees</dt>
                  <dd>{people.length ? people.map((n, i) => <span key={n}>{i > 0 && ', '}<PersonLink name={n} /></span>) : 'Unassigned'}</dd>
                </div>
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
                {task.description ? <p className="qa-modal-desc">{task.description}</p> : <p className="qa-modal-empty">No description.</p>}
              </section>

              {acceptance.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Acceptance criteria <span className="qa-modal-count">{acceptance.filter(a => a.done).length}/{acceptance.length} met</span></h3>
                  <ul className="qa-modal-ac">
                    {acceptance.map(a => (
                      <li key={a.id}>
                        <label className={a.done ? 'is-met' : ''}>
                          <input type="checkbox" checked={!!a.done} disabled={saving} onChange={() => tick(a.id)} />
                          <span>{a.text}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {kids.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Sub-tasks <span className="qa-modal-count">{kids.filter(k => k.status === 'done').length}/{kids.length} done</span></h3>
                  <ul className="qa-modal-subs">
                    {kids.map(k => (
                      <li key={k.id} className={k.status === 'done' ? 'is-done' : ''}>
                        <span className={`qa-modal-sub-status qa-modal-sub-status--${k.status === 'done' ? 'done' : k.status === 'todo' || k.status === 'backlog' ? 'todo' : 'doing'}`}>{subtaskStatusLabel(k.status)}</span>
                        <button type="button" className="qa-modal-sub-title peek-sub-link" onClick={() => setCurrentId(k.id)}>{k.title}</button>
                        {names(k.assignees).length > 0 && <span className="qa-modal-sub-who">{names(k.assignees).join(', ')}</span>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {attachments.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Attachments</h3>
                  <ul className="qa-modal-files">
                    {attachments.map(a => <li key={a.id || a.url}><a href={a.url} target="_blank" rel="noreferrer">{a.name || 'Attachment'}</a></li>)}
                  </ul>
                </section>
              )}

              {comments.length > 0 && (
                <section className="qa-modal-sec">
                  <h3>Comments <span className="qa-modal-count">{comments.length}</span></h3>
                  <ul className="qa-modal-log">
                    {comments.slice(-10).map(c => (
                      <li key={c.id}>
                        <div className="qa-modal-log-head"><strong>{c.author ? <PersonLink name={c.author} /> : 'Someone'}</strong> · {ago(c.createdAt)}</div>
                        <div className="qa-modal-log-text">{c.text}</div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>

        {error && <div className="kanban-col-error qa-modal-error">{error}</div>}
        <div className="qa-modal-foot">
          <Link href={taskPageHref(slug, version, currentId)} className="sprint-edit-full">Open in project ↗</Link>
          <button className="btn-ghost peek-close" onClick={onClose}>Close</button>
        </div>
      </div>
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
