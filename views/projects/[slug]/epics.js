import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useRouter } from '../../../lib/router-compat'
import Link from 'next/link'
import { useTaskPeek, peekClick } from '../../../components/TaskPeekModal'
import Nav from '../../../components/Nav'
import PageHeader from '../../../components/PageHeader'
import AutoTextarea from '../../../components/AutoTextarea'
import { apiFetch } from '../../../lib/api-fetch'
import { useTaskSearch } from '../../../lib/use-task-search'
import { useColumns } from '../../../lib/kanban-columns'
import {
  useEpics, createEpic, updateEpic, deleteEpic, fetchEpic, addStoryEpic, removeStoryEpic, epicIdsOf,
  EPIC_STATUSES, EPIC_STATUS, EPIC_COLORS, epicMap, pct,
} from '../../../lib/epics'

// Epic › story › sub-task. This page owns epics: create/edit them, see their progress,
// and link stories (root tasks) in or out. Sub-tasks are never linked directly — they
// ride with their story.

const today = () => new Date().toISOString().slice(0, 10)

function fmtDate(d) {
  if (!d) return ''
  const dt = new Date(`${d}T00:00:00`)
  return dt.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function storyHref(slug, story) {
  const q = new URLSearchParams({ task: story.id })
  if (story.version) q.set('version', story.version)
  return `/projects/${slug}/tasks?${q}`
}

function StatusChip({ status }) {
  const s = EPIC_STATUS[status] || EPIC_STATUS.planned
  return <span className={`epic-status epic-status--${s.tint}`}>{s.label}</span>
}

// Shows the board's column name ("QA Review", "Rework"), not the raw status key.
function TaskStatusChip({ status, statusName }) {
  return <span className="epic-task-status">{statusName ? statusName(status) : (status || 'todo').replace(/-/g, ' ')}</span>
}

// Esc closes the top dialog from anywhere on the page, not only while focus is inside
// it. `enabled` is off while another dialog sits on top (the edit form over the epic);
// the task card on top stops the event itself.
function useEscape(onEsc, enabled = true) {
  const ref = useRef(onEsc)
  ref.current = onEsc
  useEffect(() => {
    if (!enabled) return undefined
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      ref.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled])
}

function ProgressBar({ done, total }) {
  const p = pct(done, total)
  return (
    <div className="epic-progress" title={`${done} of ${total} done`}>
      <div className="epic-progress-fill" style={{ width: `${p}%` }} />
    </div>
  )
}

// --- Create / edit ---------------------------------------------------------------

function EpicFormModal({ initial, onSave, onDelete, onClose, canDelete }) {
  const [form, setForm] = useState(() => ({
    name: '', description: '', color: EPIC_COLORS[3], status: 'planned', owner: '', startDate: '', targetDate: '',
    ...(initial || {}),
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const set = k => e => setForm(p => ({ ...p, [k]: e.target.value }))

  const titleId = useId()
  useEscape(onClose)

  async function submit() {
    if (busy) return
    if (!form.name.trim()) { setError('Give the epic a name.'); return }
    setBusy(true); setError('')
    try {
      await onSave({
        name: form.name, description: form.description, color: form.color, status: form.status,
        owner: form.owner || null, startDate: form.startDate || null, targetDate: form.targetDate || null,
      })
    } catch (e) { setError(e.message); setBusy(false) }
  }

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div
        className="kanban-modal epic-form-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() } }}
      >
        <div className="kanban-modal-header">
          <span id={titleId}>{initial?.id ? 'Edit epic' : 'New epic'}</span>
          <button type="button" className="kanban-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="task-form">
          {error && <div className="kanban-col-error">{error}</div>}
          <input className="form-input" placeholder="Epic name *" aria-label="Epic name" value={form.name} onChange={set('name')} onKeyDown={e => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }} autoFocus maxLength={120} />
          <AutoTextarea className="form-input epic-form-desc" placeholder="What this epic delivers (optional)" aria-label="Description" value={form.description} onChange={set('description')} minRows={4} maxHeight={0.5} />
          <div className="task-form-row">
            <label className="task-form-date">
              <span className="task-form-date-label">Status</span>
              <select className="form-input" value={form.status} onChange={set('status')}>
                {EPIC_STATUSES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </label>
            <label className="task-form-date">
              <span className="task-form-date-label">Owner</span>
              <input className="form-input" placeholder="Optional" value={form.owner || ''} onChange={set('owner')} />
            </label>
          </div>
          <div className="task-form-row">
            <label className="task-form-date">
              <span className="task-form-date-label">Start</span>
              <input className="form-input" type="date" value={form.startDate || ''} onChange={set('startDate')} />
            </label>
            <label className="task-form-date">
              <span className="task-form-date-label">Target</span>
              <input className="form-input" type="date" value={form.targetDate || ''} onChange={set('targetDate')} />
            </label>
          </div>
          <div className="epic-swatches" role="radiogroup" aria-label="Colour">
            <span className="task-form-date-label epic-swatches-label" aria-hidden="true">Colour</span>
            {EPIC_COLORS.map((c, i) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={form.color === c}
                className={`epic-swatch${form.color === c ? ' is-on' : ''}`}
                style={{ '--status-color': c }}
                onClick={() => setForm(p => ({ ...p, color: c }))}
                title={`Colour ${i + 1}`}
                aria-label={`Colour ${i + 1}`}
              />
            ))}
          </div>
          <div className="epic-form-actions">
            {initial?.id && canDelete && (
              <button type="button" className="btn-ghost epic-danger" onClick={onDelete} disabled={busy}>Delete epic</button>
            )}
            <span className="epic-spacer" />
            <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="btn-primary" onClick={submit} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

// --- Link stories picker -------------------------------------------------------------

function LinkStoriesPanel({ slug, epic, epicsById, statusName, onDone, onCancel }) {
  const [query, setQuery] = useState('')
  const [chosenRows, setChosenRows] = useState(() => new Map()) // id → row, kept across searches
  // Esc here clears the search, or (when empty) closes the picker — never the whole
  // epic dialog, which would drop the stories ticked so far.
  function onSearchKey(e) {
    if (e.key !== 'Escape') return
    e.preventDefault()
    if (query) setQuery('')
    else if (!chosenRows.size) onCancel?.()
  }
  const [picked, setPicked] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Stories not in this epic yet (not obsolete), searched on the server (lib/task-search.js).
  const found = useTaskSearch(slug, { kind: 'story', assignee: 'all', notStatus: 'obsolete', notEpic: epic.id, limit: 100, q: query.trim(), qmode: 'phrase' }, { debounceMs: 200 })
  const stories = found.items
  const shown = stories || []

  function toggle(s) {
    setPicked(p => { const n = new Set(p); n.has(s.id) ? n.delete(s.id) : n.add(s.id); return n })
    setChosenRows(m => { const n = new Map(m); n.has(s.id) ? n.delete(s.id) : n.set(s.id, s); return n })
  }

  async function link() {
    setBusy(true); setError('')
    const chosen = [...chosenRows.values()].filter(s => picked.has(s.id))
    const failed = []
    for (const s of chosen) {
      try { await addStoryEpic(slug, s, epic.id) } catch (e) { failed.push(`${s.title}: ${e.message}`) }
    }
    setBusy(false)
    if (failed.length) { setError(failed.join('\n')); return }
    onDone()
  }

  return (
    <div className="epic-link-panel">
      <div className="epic-link-head">
        <input className="form-input" type="search" placeholder="Search stories by title or ID…" aria-label="Search stories to link" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onSearchKey} autoFocus />
      </div>
      {error && <div className="kanban-col-error epic-pre">{error}</div>}
      <div className="epic-link-list">
        {stories === null && <div className="epic-muted">Loading stories…</div>}
        {stories && shown.length === 0 && <div className="epic-muted">{query ? 'No story matches.' : 'No stories to link.'}</div>}
        {shown.map(s => {
          // A story may be in several epics: linking adds this one, the others stay.
          const others = epicIdsOf(s).map(id => epicsById[id]).filter(Boolean)
          return (
            <label key={`${s.version || ''}:${s.id}`} className="epic-link-row">
              <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s)} aria-label={`Select ${s.title}`} />
              <span className="task-number">{s.number}</span>
              <span className="epic-link-title">{s.title}</span>
              {s.version && <span className="epic-version">v{s.version}</span>}
              <TaskStatusChip status={s.status} statusName={statusName} />
              {others.map(o => <span key={o.id} className="epic-chip" style={{ '--status-color': o.color }} title={`Also in “${o.name}” — linking keeps it there too`}>◆ {o.name}</span>)}
            </label>
          )
        })}
        {found.hasMore && <button type="button" className="btn-ghost planner-more" onClick={found.loadMore} disabled={found.loading}>{found.loading ? 'Loading…' : `Load more (${found.total - shown.length} left)`}</button>}
      </div>
      <div className="epic-form-actions">
        <span className="epic-muted">{picked.size} selected</span>
        <span className="epic-spacer" />
        <button className="btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="btn-primary" onClick={link} disabled={busy || picked.size === 0}>
          {busy ? 'Linking…' : `Link ${picked.size || ''} ${picked.size === 1 ? 'story' : 'stories'}`}
        </button>
      </div>
    </div>
  )
}

// --- Detail (stories in one epic) -------------------------------------------------

function EpicDetailModal({ slug, epicId, epicsById, statusName, canLink, canManage, covered, onEdit, onClose }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [linking, setLinking] = useState(false)

  function load() {
    return fetchEpic(slug, epicId).then(setData).catch(e => setError(e.message))
  }
  // A story opens as a card on top of this one (TaskPeekModal).
  const [peek, openTask] = useTaskPeek(load)
  useEffect(() => { load() }, [slug, epicId]) // eslint-disable-line react-hooks/exhaustive-deps

  async function unlink(story) {
    if (!confirm(`Unlink “${story.title}” from this epic? The story, its sub-tasks and its other epics stay as they are.`)) return
    try { await removeStoryEpic(slug, story, epicId); await load() } catch (e) { alert(e.message) }
  }

  // The page's list is refetched after every edit/link, so it wins over this modal's
  // own (older) copy — an edit made from here shows without reopening.
  const epic = epicsById[epicId] || data?.epic
  const stories = data?.stories || []
  const p = epic?.progress
  const titleId = useId()
  const panelRef = useRef(null)
  // Off while the edit form is open over this one — Esc closes that first.
  useEscape(onClose, !covered)
  useEffect(() => { panelRef.current?.focus() }, [])

  return (
    <>
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div
        ref={panelRef}
        className="kanban-modal epic-detail-modal"
        style={{ '--status-color': epic?.color || '#94a3b8' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="kanban-modal-header epic-detail-header">
          <span className="epic-detail-title" id={titleId}>
            <span className="epic-dot" />
            {epic?.name || 'Epic'}
            {epic && <StatusChip status={epic.status} />}
          </span>
          <span className="epic-detail-actions">
            {canManage && epic && <button className="btn-ghost epic-btn-sm" onClick={() => onEdit(epic)}>Edit</button>}
            <button type="button" className="kanban-modal-close" onClick={onClose} aria-label="Close">✕</button>
          </span>
        </div>
        <div className="epic-detail-body">
          {error && <div className="kanban-col-error">{error}</div>}
          {error && !epic && <div className="epic-muted">This epic may have been deleted, or the link is wrong.</div>}
          {epic?.description && <p className="epic-detail-desc">{epic.description}</p>}
          {p && (
            <div className="epic-detail-stats">
              <div><strong>{p.storiesDone}/{p.stories}</strong> stories done</div>
              <div><strong>{p.subtasksDone}/{p.subtasks}</strong> sub-tasks done</div>
              <div><strong>{p.pointsDone}/{p.points}</strong> points</div>
              {epic.targetDate && <div>Target <strong>{fmtDate(epic.targetDate)}</strong></div>}
            </div>
          )}
          {p && <ProgressBar done={p.storiesDone} total={p.stories} />}

          {!epic && !error && <div className="epic-muted">Loading…</div>}
          {epic && <>
          <div className="epic-detail-section-head">
            <span>Stories</span>
            {canLink && !linking && <button className="btn-primary epic-btn-sm" onClick={() => setLinking(true)}>+ Link stories</button>}
          </div>

          {linking && epic && (
            <LinkStoriesPanel
              slug={slug}
              epic={epic}
              epicsById={epicsById}
              statusName={statusName}
              onCancel={() => setLinking(false)}
              onDone={() => { setLinking(false); load() }}
            />
          )}

          {!data && !error && <div className="epic-muted">Loading…</div>}
          {data && stories.length === 0 && !linking && (
            <div className="epic-muted">No stories yet. Link existing stories, or pick this epic when you add a story.</div>
          )}
          <div className="epic-story-list">
            {stories.map(s => (
              <div key={`${s.version || ''}:${s.id}`} className="epic-story-row">
                <span className="task-number">{s.number}</span>
                <Link prefetch={false} href={storyHref(slug, s)} className="epic-story-title" onClick={peekClick(openTask, { slug, version: s.version, id: s.id })}>{s.title}</Link>
                {s.version && <span className="epic-version">v{s.version}</span>}
                <TaskStatusChip status={s.status} statusName={statusName} />
                {s.qaNote && <span className="planner-qa" title={`Sent back from QA: ${s.qaNote}`}>↩ QA: {s.qaNote}</span>}
                <span className="epic-muted epic-story-subs" title="Sub-tasks done">
                  {s.subtasks ? `${s.subtasksDone}/${s.subtasks} sub-tasks` : 'no sub-tasks'}
                </span>
                {canLink && <button className="task-action-btn" onClick={() => unlink(s)} title="Unlink from epic" aria-label={`Unlink ${s.title} from this epic`}>✕</button>}
              </div>
            ))}
          </div>
          </>}
        </div>
      </div>
    </div>
    {peek}
    </>
  )
}

// --- Page --------------------------------------------------------------------------

export default function ProjectEpics() {
  const router = useRouter()
  const { slug, epic: openId } = router.query
  const [projectName, setProjectName] = useState('')
  const { epics, canManage, canLink, canDelete, loading, error, reload } = useEpics(slug)
  const [filter, setFilter] = useState('active')
  const [editing, setEditing] = useState(null) // null | {} (new) | epic
  const columns = useColumns(slug)
  const statusName = useMemo(() => {
    const m = Object.fromEntries(columns.map(c => [c.status, c.label]))
    return st => m[st || 'todo'] || String(st || 'todo').replace(/-/g, ' ')
  }, [columns])

  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(`/api/projects/${slug}?slim=1`).then(r => (r.ok ? r.json() : null)).then(p => p && setProjectName(p.name || '')).catch(() => {})
  }, [router.isReady, slug])

  const epicsById = useMemo(() => epicMap(epics), [epics])
  const shown = epics.filter(e => filter === 'all' || (filter === 'active' ? e.status !== 'done' : e.status === filter))
  const counts = {
    active: epics.filter(e => e.status !== 'done').length,
    done: epics.filter(e => e.status === 'done').length,
    all: epics.length,
  }

  // The open epic lives in the URL so it is linkable and Back closes it.
  function openEpic(id) {
    const href = id ? `/projects/${slug}/epics?epic=${encodeURIComponent(id)}` : `/projects/${slug}/epics`
    router.replace(href, undefined, { shallow: true })
  }

  async function save(fields) {
    if (editing?.id) await updateEpic(slug, editing.id, fields)
    else await createEpic(slug, fields)
    setEditing(null)
  }

  async function remove() {
    const e = editing
    const n = e?.progress?.stories || 0
    if (!confirm(`Delete epic “${e.name}”?${n ? ` Its ${n} ${n === 1 ? 'story is' : 'stories are'} unlinked, not deleted.` : ''} This cannot be undone.`)) return
    try {
      await deleteEpic(slug, e.id)
      setEditing(null)
      if (openId === e.id) openEpic(null)
    } catch (err) { alert(err.message) }
  }

  return (
    <>
      <Nav projectName={projectName} />
      <main className="page page--full">
        <PageHeader
          title="Epics"
          subtitle="Big pieces of work. Each epic groups stories, and progress rolls up from them."
          actions={canManage && <button className="btn-primary" onClick={() => setEditing({})}>+ New Epic</button>}
        />

        <div className="epic-filters" role="tablist" aria-label="Epic status">
          {[['active', 'Active'], ['done', 'Done'], ['all', 'All']].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={`epic-filter${filter === k ? ' is-on' : ''}`} onClick={() => setFilter(k)}>
              {label} <span className="epic-filter-count">{counts[k]}</span>
            </button>
          ))}
        </div>

        {error && <div className="kanban-col-error">{error}</div>}
        {loading && <div className="epic-grid">{[0, 1, 2].map(i => <span key={i} className="skeleton epic-skeleton" />)}</div>}

        {!loading && shown.length === 0 && (
          <div className="section-card epic-empty">
            {epics.length === 0
              ? <>
                  <div>No epics yet.{canManage ? ' Create one to start grouping your stories.' : ''}</div>
                  {canManage && <button type="button" className="btn-primary epic-empty-cta" onClick={() => setEditing({})}>+ New Epic</button>}
                </>
              : <>No {filter === 'done' ? 'done' : 'active'} epics. <button type="button" className="planner-link-btn" onClick={() => setFilter('all')}>Show all epics</button></>}
          </div>
        )}

        {!loading && shown.length > 0 && (
          <div className="epic-grid">
            {shown.map(e => {
              const p = e.progress || {}
              const late = e.targetDate && e.status !== 'done' && e.targetDate < today()
              return (
                <button key={e.id} className="epic-card" style={{ '--status-color': e.color }} onClick={() => openEpic(e.id)}>
                  <div className="epic-card-top">
                    <span className="epic-card-name">{e.name}</span>
                    <StatusChip status={e.status} />
                  </div>
                  {e.description && <p className="epic-card-desc">{e.description}</p>}
                  <ProgressBar done={p.storiesDone || 0} total={p.stories || 0} />
                  <div className="epic-card-meta">
                    <span><strong>{p.storiesDone || 0}/{p.stories || 0}</strong> stories</span>
                    <span>{p.subtasksDone || 0}/{p.subtasks || 0} sub-tasks</span>
                    <span>{pct(p.storiesDone, p.stories)}%</span>
                  </div>
                  {(e.startDate || e.targetDate || e.owner) && (
                    <div className="epic-card-foot">
                      {e.owner && <span>{e.owner}</span>}
                      {(e.startDate || e.targetDate) && (
                        <span className={late ? 'epic-late' : ''}>
                          {fmtDate(e.startDate) || '…'} → {fmtDate(e.targetDate) || '…'}{late ? ' · overdue' : ''}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {typeof openId === 'string' && openId && (
          <EpicDetailModal
            key={openId}
            slug={slug}
            epicId={openId}
            epicsById={epicsById}
            statusName={statusName}
            canLink={canLink}
            canManage={canManage}
            covered={!!editing}
            onEdit={e => setEditing(e)}
            onClose={() => openEpic(null)}
          />
        )}

        {editing && (
          <EpicFormModal
            initial={editing.id ? editing : null}
            canDelete={canDelete}
            onSave={async fields => { await save(fields); reload() }}
            onDelete={remove}
            onClose={() => setEditing(null)}
          />
        )}
      </main>
    </>
  )
}
