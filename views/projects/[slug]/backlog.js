import { useCallback, useEffect, useMemo, useState } from 'react'
import { assigneesUrl, accessUrl } from '../../../lib/config-cache'
import { useRouter } from '../../../lib/router-compat'
import Link from 'next/link'
import Nav from '../../../components/Nav'
import PageHeader from '../../../components/PageHeader'
import TaskForm, { blankForm } from '../../../components/TaskForm'
import { apiFetch } from '../../../lib/api-fetch'
import { useTaskSearch } from '../../../lib/use-task-search'
import { useColumns } from '../../../lib/kanban-columns'
import { scopeUserToProject } from '../../../lib/scoped-user'
import { hasPerm, isNestingCapped } from '../../../lib/client-permissions'
import { useEpics, epicMap, epicIdsOf, addStoryEpic, removeStoryEpic, updateStory, notifyEpicsChanged } from '../../../lib/epics'
import EpicMenu from '../../../components/EpicMenu'
import { useSprintIndex, addStoriesToSprint } from '../../../lib/sprints'
import { useTaskPeek, peekClick } from '../../../components/TaskPeekModal'

// The backlog: every story (root task) still in the `backlog` status, across all
// versions, grouped by epic. New stories land here — the task POST defaults a root
// task to `backlog` — and leave it when someone moves them to To Do (or drags them
// on the board). Sub-tasks are not listed; they follow their story.

const NO_EPIC = '__none'

function storyHref(slug, story) {
  const q = new URLSearchParams({ task: story.id })
  if (story.version) q.set('version', story.version)
  return `/projects/${slug}/tasks?${q}`
}

export default function ProjectBacklog({ currentUser }) {
  const router = useRouter()
  const { slug } = router.query
  const [projectName, setProjectName] = useState('')
  const [access, setAccess] = useState(null)
  const [labels, setLabels] = useState([])
  const [assignees, setAssignees] = useState([])
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState('')
  const [epicFilter, setEpicFilter] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const savedColumns = useColumns(slug)
  const { epics } = useEpics(slug)
  const epicsById = useMemo(() => epicMap(epics), [epics])
  // Planned/active sprints a story can be planned into (project:update or sprint:plan).
  const { sprints, canPlan } = useSprintIndex(slug)
  const openSprints = sprints.filter(s => s.status !== 'completed')

  // Backlog stories, searched / filtered / sorted on the server (lib/task-search.js):
  // priority first, then oldest. `count` is the unfiltered backlog size for "x of y",
  // asked for only while a filter is on (otherwise `found.total` is that number).
  const found = useTaskSearch(slug, { kind: 'story', assignee: 'all', status: 'backlog', sort: 'priority', limit: 200, q: query.trim(), qmode: 'phrase', epic: epicFilter }, { debounceMs: 200 })
  const filtered = !!(query.trim() || epicFilter)
  const count = useTaskSearch(slug, { kind: 'story', assignee: 'all', status: 'backlog', limit: 1 }, { enabled: filtered })
  const tasks = found.items
  const { reload: reloadFound } = found
  const { reload: reloadCount } = count
  const load = useCallback(async () => { reloadFound(); if (filtered) reloadCount() }, [reloadFound, reloadCount, filtered])
  // A story opens as a card here (TaskPeekModal), not on the task page.
  const [peek, openTask] = useTaskPeek(load)

  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(`/api/projects/${slug}?slim=1`).then(r => (r.ok ? r.json() : null)).then(p => p && setProjectName(p.name || '')).catch(() => {})
    apiFetch(accessUrl(slug)).then(r => (r.ok ? r.json() : null)).then(setAccess).catch(() => {})
    apiFetch(`/api/projects/${slug}/labels`).then(r => (r.ok ? r.json() : [])).then(l => setLabels(Array.isArray(l) ? l : [])).catch(() => {})
    apiFetch(assigneesUrl()).then(r => (r.ok ? r.json() : [])).then(a => setAssignees(Array.isArray(a) ? a : [])).catch(() => {})
  }, [router.isReady, slug])

  const scopedUser = useMemo(() => scopeUserToProject(currentUser, access), [currentUser, access])
  // A story is a root task, which a nesting-capped account may not create.
  const canCreate = hasPerm(scopedUser, 'task:create') && !isNestingCapped(scopedUser)
  const canEdit = hasPerm(scopedUser, 'task:update')
  const hasTodo = savedColumns.some(c => c.status === 'todo')

  // The story's epics that still exist (a deleted epic's id may linger until saved).
  const liveEpics = useCallback(t => epicIdsOf(t).filter(id => epicsById[id]), [epicsById])

  const stories = useMemo(() => tasks || [], [tasks])

  // Epic groups in the epics' own order, then "No epic" last.
  // A story in several epics is listed under each of them.
  const groups = useMemo(() => {
    const byEpic = {}
    for (const s of stories) {
      const ids = liveEpics(s)
      for (const key of ids.length ? ids : [NO_EPIC]) (byEpic[key] = byEpic[key] || []).push(s)
    }
    const out = epics.filter(e => byEpic[e.id]).map(e => ({ key: e.id, epic: e, items: byEpic[e.id] }))
    if (byEpic[NO_EPIC]) out.push({ key: NO_EPIC, epic: null, items: byEpic[NO_EPIC] })
    return out
  }, [stories, epics, liveEpics])

  // `done` is a short confirmation for moves that take the story off this list.
  async function act(story, fn, done = '') {
    setBusyId(story.id); setError(''); setNotice('')
    try { await fn(); if (done) setNotice(done); await load() } catch (e) { setError(e.message) }
    setBusyId(null)
  }

  async function addStory(form, opts = {}) {
    setError('')
    const body = {
      ...form,
      parentId: null,
      category: form.category || null,
      epicIds: Array.isArray(form.epicIds) ? form.epicIds : [],
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      numberOverride: form.numberOverride || null,
      points: form.points === '' || form.points == null ? null : Number(form.points),
    }
    const res = await apiFetch(`/api/projects/${slug}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) { setError((await res.json().catch(() => ({}))).error || 'Could not add the story.'); return }
    if (!opts.keepOpen) setAdding(false)
    if (body.epicIds.length) notifyEpicsChanged(slug)
    load()
  }

  const total = filtered ? count.total : found.total

  return (
    <>
      <Nav projectName={projectName} />
      <main className="page page--full">
        <PageHeader
          title="Backlog"
          subtitle="New stories land here. Link each one to an epic and plan it into a sprint when it's ready."
          actions={canCreate && !adding && <button className="btn-primary" onClick={() => setAdding(true)}>+ New Story</button>}
        />

        {adding && (
          <div className="section-card backlog-add">
            <TaskForm
              initial={{ ...blankForm(), status: 'backlog' }}
              onSave={addStory}
              onCancel={() => setAdding(false)}
              label="Add Story"
              titlePlaceholder="Story title *"
              assignees={assignees}
              showCreator
              currentUser={currentUser}
              allowAddAnother
              columns={savedColumns}
              labels={labels}
              epics={epics}
              showEpic
            />
          </div>
        )}

        <div className="backlog-toolbar">
          <input className="form-input backlog-search" type="search" placeholder="Search by title or ID…" aria-label="Search the backlog" value={query} onChange={e => setQuery(e.target.value)} />
          <select className="form-input backlog-epic-filter" value={epicFilter} onChange={e => setEpicFilter(e.target.value)} title="Filter by epic" aria-label="Filter by epic">
            <option value="">All epics</option>
            {epics.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            <option value={NO_EPIC}>No epic</option>
          </select>
          {tasks && (
            <span className="epic-muted" role="status">
              {filtered ? `${found.total} of ${total} ${total === 1 ? 'story' : 'stories'}` : `${total} ${total === 1 ? 'story' : 'stories'}`}
            </span>
          )}
          {filtered && <button type="button" className="planner-link-btn" onClick={() => { setQuery(''); setEpicFilter('') }}>Clear filters</button>}
        </div>

        {error && <div className="kanban-col-error" role="alert">{error}</div>}
        {notice && <div className="planner-notice backlog-notice" role="status">{notice}</div>}
        {tasks === null && <span className="skeleton backlog-skeleton" aria-busy="true" aria-label="Loading backlog" />}
        {tasks && groups.length === 0 && (
          <div className="section-card epic-empty">
            {total === 0 && !filtered
              ? <>The backlog is empty.{canCreate ? ' New stories land here — use + New Story to add one.' : ' New stories land here until someone plans them.'}</>
              : <>No stories match these filters. <button type="button" className="planner-link-btn" onClick={() => { setQuery(''); setEpicFilter('') }}>Clear filters</button></>}
          </div>
        )}

        {groups.map(g => (
          <section key={g.key} className="section-card backlog-group" style={{ '--status-color': g.epic?.color || '#94a3b8' }}>
            <div className="backlog-group-head">
              <span className="epic-dot" />
              {g.epic
                ? <Link prefetch={false} href={`/projects/${slug}/epics?epic=${encodeURIComponent(g.epic.id)}`} className="backlog-group-name">{g.epic.name}</Link>
                : <span className="backlog-group-name">No epic</span>}
              <span className="epic-filter-count">{g.items.length}</span>
            </div>
            {g.items.map(s => {
              const subs = s.subtasks || 0
              return (
                <div key={`${s.version || ''}:${s.id}`} className="backlog-row">
                  <span className={`backlog-priority backlog-priority--${s.priority || 'medium'}`} title={`${s.priority || 'medium'} priority`} role="img" aria-label={`${s.priority || 'medium'} priority`} />
                  <span className="task-number">{s.number}</span>
                  <Link prefetch={false} href={storyHref(slug, s)} className="backlog-title" onClick={peekClick(openTask, { slug, version: s.version, id: s.id })}>{s.title}</Link>
                  {s.version && <span className="epic-version">v{s.version}</span>}
                  {Number(s.carryOver) > 0 && (
                    <span className={`carry-badge${s.carryOver > 1 ? ' carry-badge--hot' : ''}`} title={`Carried over from ${s.carryOver} sprint${s.carryOver > 1 ? 's' : ''}`}>↻ {s.carryOver}</span>
                  )}
                  {subs > 0 && <span className="epic-muted">{subs} sub-task{subs === 1 ? '' : 's'}</span>}
                  {canEdit ? (
                    <EpicMenu
                      epics={epics}
                      value={epicIdsOf(s)}
                      disabled={busyId === s.id}
                      onToggle={(id, on) => act(s, () => (on ? addStoryEpic(slug, s, id) : removeStoryEpic(slug, s, id)))}
                    />
                  ) : null}
                  {canPlan && openSprints.length > 0 && (
                    <select
                      className="form-input backlog-epic-select"
                      value=""
                      disabled={busyId === s.id}
                      onChange={e => {
                        const id = e.target.value
                        const sp = openSprints.find(x => x.id === id)
                        if (id) act(s, () => addStoriesToSprint(slug, id, [s.id]), `“${s.title}” added to ${sp?.name || 'the sprint'} — it moved to To Do.`)
                      }}
                      title="Plan into a sprint — the story moves to To Do"
                      aria-label={`Add ${s.title} to a sprint`}
                    >
                      <option value="">Add to sprint…</option>
                      {openSprints.map(sp => <option key={sp.id} value={sp.id}>{sp.name}{sp.status === 'active' ? ' (active)' : ''}</option>)}
                    </select>
                  )}
                  {canEdit && hasTodo && (
                    <button
                      className="btn-ghost backlog-ready"
                      disabled={busyId === s.id}
                      onClick={() => act(s, () => updateStory(slug, s, { status: 'todo' }), `“${s.title}” moved to To Do.`)}
                      title="Move to To Do (leaves the backlog)"
                      aria-label={`Move ${s.title} to To Do`}
                    >
                      → To Do
                    </button>
                  )}
                </div>
              )
            })}
          </section>
        ))}
        {found.hasMore && <button type="button" className="btn-ghost planner-more" onClick={found.loadMore} disabled={found.loading}>{found.loading ? 'Loading…' : `Load more (${found.total - stories.length} left)`}</button>}
      </main>
      {peek}
    </>
  )
}
