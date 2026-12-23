import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTaskSearch } from '../lib/use-task-search'
import { useEpics, epicMap, epicIdsOf } from '../lib/epics'
import { useColumns } from '../lib/kanban-columns'
import Link from 'next/link'
import { useTaskPeek, peekClick, taskPageHref } from './TaskPeekModal'
import { reworkNote } from '../lib/qa-note'
import { addStoriesToSprint, removeStoriesFromSprint, dateRange, pointsOf, SPRINT_STATUS } from '../lib/sprints'
import { SprintFormModal, ExpandableText } from './SprintModals'

// Sprint planning: unplanned stories on the left, the chosen sprint on the right.
// Membership is by story — a story's sub-tasks come with it, and its points are the
// whole subtree's. A story already in another open sprint is not offered; one carried
// over keeps its ↻ count so slipping work is visible while planning.

export default function SprintPlanner({ slug, sprints, velocity, canManage, canPlan = canManage, initialSprintId, onCreateSprint, onChanged }) {
  const open = useMemo(() => sprints.filter(s => s.status !== 'completed'), [sprints])
  const [sprintId, setSprintId] = useState(initialSprintId || '')
  const [editing, setEditing] = useState(false)
  const [query, setQuery] = useState('')
  const [epicFilter, setEpicFilter] = useState('')
  const [onlyBacklog, setOnlyBacklog] = useState(false)
  const [picked, setPicked] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const { epics } = useEpics(slug)
  const epicsById = useMemo(() => epicMap(epics), [epics])
  const columns = useColumns(slug)
  // The board's own column names ("Rework", "QA Review"), not the raw status keys.
  const statusName = useMemo(() => {
    const m = Object.fromEntries(columns.map(c => [c.status, c.label]))
    return st => m[st || 'todo'] || String(st || 'todo').replace(/-/g, ' ')
  }, [columns])

  // Default to the planned sprint after the active one — that is what gets planned —
  // else the active sprint.
  useEffect(() => {
    if (sprintId && open.some(s => s.id === sprintId)) return
    const planned = open.filter(s => s.status === 'planned')
    setSprintId((planned[0] || open[0])?.id || '')
  }, [open, sprintId])

  // Unplanned stories, filtered, sorted and paged on the server (lib/task-search.js):
  // not done / obsolete, not already in a planned or active sprint; most carried-over
  // first, then priority. Points are each story's whole subtree (`subtreePoints`).
  const avail = useTaskSearch(slug, {
    kind: 'story', assignee: 'all', notStatus: 'done,obsolete', notInOpenSprint: '1', sort: 'planning', limit: 200,
    q: query.trim(), qmode: 'phrase', epic: epicFilter, status: onlyBacklog ? 'backlog' : '',
  }, { debounceMs: 200 })
  const tasks = avail.items
  const sprint = open.find(s => s.id === sprintId) || null
  // The chosen sprint's stories, for their subtree points.
  const plannedIds = (sprint?.storyIds || []).join(',')
  const plannedRows = useTaskSearch(slug, { ids: plannedIds, assignee: 'all', limit: 200 }, { enabled: !!plannedIds })
  const { reload: reloadAvail } = avail
  const { reload: reloadPlanned } = plannedRows
  const loadTasks = useCallback(() => { reloadAvail(); if (plannedIds) reloadPlanned() }, [reloadAvail, reloadPlanned, plannedIds])
  // Sprint membership changed (add / remove / another tab): what is unplanned changed too.
  // Not on first render: the searches above are already loading.
  const seenSprints = useRef(sprints)
  useEffect(() => {
    if (seenSprints.current === sprints) return
    seenSprints.current = sprints
    loadTasks()
  }, [sprints]) // eslint-disable-line react-hooks/exhaustive-deps
  // A story opens as a card in place (status, details, sub-tasks, acceptance) —
  // planning stays where it was. Edits there refresh both lists.
  const [peek, openTask] = useTaskPeek(useCallback(() => { loadTasks(); onChanged?.() }, [loadTasks, onChanged]))
  const titleLink = t => (
    <Link
      prefetch={false}
      href={taskPageHref(slug, t.version, t.id)}
      className="planner-title planner-title-link"
      title="Open details"
      onClick={peekClick(openTask, { slug, version: t.version, id: t.id })}
    >
      {t.title}
    </Link>
  )

  // Subtree points per story id, from whichever server rows we hold.
  const subtreePoints = useMemo(() => {
    const out = {}
    for (const t of [...(tasks || []), ...(plannedRows.items || [])]) if (t.subtreePoints != null) out[t.id] = t.subtreePoints
    return out
  }, [tasks, plannedRows.items])
  const available = tasks || []

  const planned = sprint ? (sprint.stories || []) : []
  const plannedPoints = planned.reduce((n, s) => n + (subtreePoints[s.id] || pointsOf(s)), 0)
  const pickedPoints = [...picked].reduce((n, id) => n + (subtreePoints[id] || 1), 0)
  const limit = sprint?.capacityPoints ?? velocity ?? null
  const limitLabel = sprint?.capacityPoints != null ? 'capacity' : 'avg velocity'
  const over = limit != null && plannedPoints + pickedPoints > limit

  function toggle(id) {
    setPicked(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  // "Select all" covers the stories on screen (the current search / filter).
  const allShownPicked = available.length > 0 && available.every(t => picked.has(t.id))
  function toggleAllShown() {
    setPicked(p => {
      const n = new Set(p)
      for (const t of available) allShownPicked ? n.delete(t.id) : n.add(t.id)
      return n
    })
  }

  async function add() {
    if (!sprint || !picked.size) return
    setBusy(true); setError(''); setNotice('')
    try {
      await addStoriesToSprint(slug, sprint.id, [...picked])
      setNotice(`${picked.size} ${picked.size === 1 ? 'story' : 'stories'} added to ${sprint.name}. Backlog stories moved to To Do.`)
      setPicked(new Set())
    } catch (e) { setError(e.message) }
    setBusy(false)
  }

  async function remove(story) {
    setBusy(true); setError(''); setNotice('')
    try { await removeStoriesFromSprint(slug, sprint.id, [story.id]) } catch (e) { setError(e.message) }
    setBusy(false)
  }

  if (!open.length) {
    return (
      <div className="section-card epic-empty">
        No planned or active sprint to plan into.
        {canManage && <> <button className="btn-primary epic-btn-sm" onClick={onCreateSprint}>+ New Sprint</button></>}
      </div>
    )
  }

  return (
    <div className="planner">
      <div className="planner-col section-card">
        <div className="planner-head">
          <strong>Unplanned stories <span className="epic-filter-count">{avail.total}</span></strong>
          {canPlan && available.length > 1 && (
            <label className="planner-toggle">
              <input type="checkbox" checked={allShownPicked} onChange={toggleAllShown} /> Select all shown
            </label>
          )}
        </div>
        {!canPlan && <div className="planner-readonly">View only — you can't add stories to sprints in this project.</div>}
        <div className="planner-filters">
          <input className="form-input" type="search" placeholder="Search by title or ID…" aria-label="Search unplanned stories" value={query} onChange={e => setQuery(e.target.value)} />
          <select className="form-input" value={epicFilter} onChange={e => setEpicFilter(e.target.value)} aria-label="Filter by epic">
            <option value="">All epics</option>
            {epics.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            <option value="__none">No epic</option>
          </select>
          <label className="planner-toggle">
            <input type="checkbox" checked={onlyBacklog} onChange={e => setOnlyBacklog(e.target.checked)} /> Backlog only
          </label>
        </div>
        <div className="planner-list">
          {tasks === null && <div className="epic-muted planner-empty">Loading stories…</div>}
          {tasks && available.length === 0 && (
            <div className="epic-muted planner-empty">
              {query || epicFilter || onlyBacklog
                ? <>No story matches. <button type="button" className="planner-link-btn" onClick={() => { setQuery(''); setEpicFilter(''); setOnlyBacklog(false) }}>Clear filters</button></>
                : 'Nothing left to plan — every open story is already in a sprint.'}
            </div>
          )}
          {available.map(t => {
            const storyEpics = epicIdsOf(t).map(id => epicsById[id]).filter(Boolean)
            return (
              <label key={`${t.version || ''}:${t.id}`} className={`planner-row${picked.has(t.id) ? ' is-on' : ''}`}>
                {canPlan && <input type="checkbox" checked={picked.has(t.id)} onChange={() => toggle(t.id)} aria-label={`Select ${t.title}`} />}
                <span className="task-number">{t.number}</span>
                {titleLink(t)}
                {Number(t.carryOver) > 0 && <span className={`carry-badge${t.carryOver > 1 ? ' carry-badge--hot' : ''}`} title={`Carried over ${t.carryOver}×`}>↻ {t.carryOver}</span>}
                {reworkNote(t, () => null) && <span className="planner-qa" title={`Sent back from QA: ${t.qa.note}`}>↩ QA: {t.qa.note}</span>}
                {storyEpics.map(e => <span key={e.id} className="epic-chip planner-epic-chip" style={{ '--status-color': e.color }} title={`Epic: ${e.name}`}>◆ {e.name}</span>)}
                <span className="epic-task-status">{statusName(t.status)}</span>
                <span className="planner-pts" title="Story points (whole story, sub-tasks included)">{subtreePoints[t.id] || 1}p</span>
              </label>
            )
          })}
          {avail.hasMore && <button type="button" className="btn-ghost planner-more" onClick={avail.loadMore} disabled={avail.loading}>{avail.loading ? 'Loading…' : `Load more (${avail.total - available.length} left)`}</button>}
        </div>
        {canPlan && (
          <div className="planner-foot">
            <span className="epic-muted">
              {picked.size} selected · {pickedPoints}p
              {picked.size > 0 && <> · <button type="button" className="planner-link-btn" onClick={() => setPicked(new Set())}>Clear</button></>}
            </span>
            <button className="btn-primary" onClick={add} disabled={busy || !picked.size || !sprint}>
              {busy ? 'Adding…' : `Add to ${sprint ? sprint.name : 'sprint'} →`}
            </button>
          </div>
        )}
      </div>

      <div className="planner-col section-card">
        <div className="planner-head">
          <select className="form-input planner-sprint-select" value={sprintId} onChange={e => setSprintId(e.target.value)} aria-label="Sprint to plan">
            {open.map(s => <option key={s.id} value={s.id}>{s.name} — {SPRINT_STATUS[s.status].label}</option>)}
          </select>
          {sprint && <span className="epic-muted">{dateRange(sprint)}</span>}
          {sprint && canManage && <button className="btn-ghost epic-btn-sm planner-edit" onClick={() => setEditing(true)}>Edit</button>}
        </div>
        {sprint && (
          <>
            {sprint.goal && <div className="sprint-goal">🎯 {sprint.goal}</div>}
            <ExpandableText key={sprint.id} text={sprint.description} />
            <div className={`planner-load${over ? ' is-over' : ''}`}>
              <div className="planner-load-nums">
                <strong>{plannedPoints}{pickedPoints ? ` + ${pickedPoints}` : ''}p</strong> planned
                {limit != null ? <> of <strong>{limit}p</strong> {limitLabel}</> : <span className="epic-muted"> · set a capacity or finish a sprint to get a limit</span>}
              </div>
              {limit != null && (
                <div className="epic-progress planner-load-bar" role="progressbar" aria-label={`Planned points against ${limitLabel}`} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={plannedPoints + pickedPoints}>
                  <div className="epic-progress-fill" style={{ width: `${Math.min(100, ((plannedPoints + pickedPoints) / Math.max(limit, 1)) * 100)}%` }} />
                </div>
              )}
              {over && <div className="planner-warn">⚠ Over {limitLabel} by {Math.round((plannedPoints + pickedPoints - limit) * 10) / 10}p — this sprint is likely to carry work over.</div>}
            </div>
          </>
        )}
        {error && <div className="kanban-col-error">{error}</div>}
        {notice && <div className="planner-notice">{notice}</div>}
        <div className="planner-list">
          {sprint && planned.length === 0 && <div className="epic-muted planner-empty">{canPlan ? 'No stories yet — tick some on the left, then Add.' : 'No stories planned yet.'}</div>}
          {planned.map(s => {
            const storyEpics = epicIdsOf(s).map(id => epicsById[id]).filter(Boolean)
            const carriedIn = (sprint.carriedInStoryIds || []).includes(s.id)
            return (
              <div key={s.id} className="planner-row">
                <span className="task-number">{s.number}</span>
                {titleLink(s)}
                {carriedIn && <span className="carry-badge" title="Carried in from the previous sprint">carried in</span>}
                {Number(s.carryOver) > 0 && <span className={`carry-badge${s.carryOver > 1 ? ' carry-badge--hot' : ''}`} title={`Carried over ${s.carryOver}×`}>↻ {s.carryOver}</span>}
                {reworkNote(s, () => null) && <span className="planner-qa" title={`Sent back from QA: ${s.qa.note}`}>↩ QA: {s.qa.note}</span>}
                {storyEpics.map(e => <span key={e.id} className="epic-chip planner-epic-chip" style={{ '--status-color': e.color }} title={`Epic: ${e.name}`}>◆ {e.name}</span>)}
                <span className="epic-task-status">{statusName(s.status)}</span>
                <span className="planner-pts">{subtreePoints[s.id] || pointsOf(s)}p</span>
                {canPlan && <button className="task-action-btn" onClick={() => remove(s)} disabled={busy} title="Remove from sprint" aria-label={`Remove ${s.title} from the sprint`}>✕</button>}
              </div>
            )
          })}
        </div>
      </div>
      {peek}
      {editing && sprint && <SprintFormModal slug={slug} sprint={sprint} onClose={() => setEditing(false)} onSaved={() => onChanged?.()} />}
    </div>
  )
}
