import { useEffect, useMemo, useRef, useState } from 'react'
import { useTaskSearch } from '../lib/use-task-search'
import { isLeadUser, statusBlockedFor, subtaskDoneOpen } from '../lib/roles'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'
import { needsHours, askHours, hoursBlockers, hoursMissingMessage } from '../lib/subtask-hours'
import { reviewBlockers, subtasksOpenMessage } from '../lib/review-gate'
import { hasPerm, isSuperAdmin } from '../lib/client-permissions'
import { enqueue } from '../lib/submit-queue'
import { statusOptimistic } from '../lib/task-cascade'
import { statusOptions } from '../lib/subtask-status'
import SubtaskList from './SubtaskList'
import SubtaskBoard, { CardsSwitch } from './SubtaskBoard'
import { useColumns, columnsWithTaskStatuses, saveColumns } from '../lib/kanban-columns'
import { unmetAcceptance, acceptanceProgress } from '../lib/task-acceptance'
import PersonLink from './PersonLink'
import { reworkNote } from '../lib/qa-note'
import { TEAMS } from '../lib/task-teams'
import { notifySprintsChanged } from '../lib/sprints'
import { useTaskPeek } from './TaskPeekModal'
import { useColumnEditor } from './ColumnEditor'
import { CadenceModal } from './SprintModals'
import MoreMenu from './MoreMenu'

const PRIORITY_COLOR = { low: '#64748b', medium: '#f59e0b', high: '#dc2626', critical: '#9f1239' }
const PRIORITY_LABEL = { low: 'Low', medium: 'Med', high: 'High', critical: 'Crit' }

function isOverdue(dueDate) {
  if (!dueDate) return false
  return new Date(dueDate) < new Date()
}

function formatDate(d) {
  if (!d) return null
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function assigneeNames(task) {
  const list = Array.isArray(task?.assignees) ? task.assignees : (task?.assignee ? [task.assignee] : [])
  return list.map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)
}

// The sprint's own kanban: the same statuses the project board uses, but scoped to
// one sprint's membership and nothing else. It is where a sprint is *run* — drag a
// card and the sprint's progress bar, its burndown and its velocity all move with it
// — while the Kanban tab stays the place where the backlog is shaped.
//
// Deliberately not KanbanBoard: that board owns column editing, filters and
// creation, none of which belong inside a sprint banner. Moving a card is the one
// mutation here; a click opens the shared task card (TaskPeekModal), the same one the
// Tasks list and every other page use.
export default function SprintBoard({ slug, tasks, currentUser, taskAcl, taskPrefix, hiddenStatuses, canManage }) {
  // The project's saved columns, plus this tab's own edits until the save answers.
  const savedColumns = useColumns(slug)
  const [serverColumns, setServerColumns] = useState(savedColumns)
  useEffect(() => { setServerColumns(savedColumns) }, [savedColumns])
  const [colError, setColError] = useState('')
  function commitColumns(next, moveTo) {
    setServerColumns(next)
    setColError('')
    return saveColumns(slug, next, moveTo).catch(err => {
      setColError(err.message || 'Could not save columns')
      setServerColumns(savedColumns)
      if (moveTo) throw err   // the delete dialog shows it
    })
  }
  const canEditColumns = isSuperAdmin(currentUser)
  const columnEditor = useColumnEditor({
    canEdit: canEditColumns, columns: serverColumns, tasks, commit: commitColumns,
    error: colError, setError: setColError, onMoved: () => notifySprintsChanged(slug),
  })
  const [showSprintSettings, setShowSprintSettings] = useState(false)
  // A card parked in a status with no column (deleted, or set from another project's
  // layout) would otherwise be invisible — and invisible work in a sprint reads as
  // work that does not exist.
  const columns = useMemo(() => columnsWithTaskStatuses(serverColumns, tasks), [serverColumns, tasks])
  // Planned work is never in Backlog (planning promotes it to To Do), so the sprint
  // board drops that column; the sprint settings can drop others too (`hiddenStatuses`
  // in the sprint config — Sprints → ⚙ Settings → Board columns). A dropped column of
  // open work comes back while a sprint story sits there — hiding it would hide the
  // story. Done and Obsolete are closed work (still in the progress numbers), so those
  // stay hidden. Status pickers keep every column: this is a view, not a rule.
  const hidden = useMemo(() => new Set(['backlog', ...(Array.isArray(hiddenStatuses) ? hiddenStatuses : [])]), [hiddenStatuses])
  const boardColumns = useMemo(
    () => columns.filter(c => !hidden.has(c.status)
      || (c.status !== 'done' && c.status !== 'obsolete' && (tasks || []).some(t => !t.parentId && t.status === c.status))),
    [columns, tasks, hidden],
  )

  const [draggingId, setDraggingId] = useState(null)
  const [overStatus, setOverStatus] = useState(null)
  const wrapRef = useRef(null)
  const panState = useRef({ isPanning: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 })

  const [peek, openPeek] = useTaskPeek(() => notifySprintsChanged(slug))
  // The one story whose sub-tasks are expanded — opening another collapses it.
  const [openSubsFor, setOpenSubsFor] = useState(null)

  // What the cards are: stories, or every sub-task on its own (components/SubtaskBoard.js).
  const cardsKey = `sprint-cards:${slug}`
  const [cardsView, setCardsView] = useState('stories')
  useEffect(() => {
    try { setCardsView(localStorage.getItem(cardsKey) === 'subtasks' ? 'subtasks' : 'stories') } catch {}
  }, [cardsKey])
  const subtaskView = cardsView === 'subtasks'
  function chooseCards(next) {
    setCardsView(next)
    try { localStorage.setItem(cardsKey, next) } catch {}
  }

  // Same rules the project board applies, and the same ones the task PUT enforces:
  // admins edit anything, an assignee may move only their own card, and only into a
  // status the project ACL and the superadmin blocklist both allow.
  const canEditAll = !!currentUser?.isAdmin || (isLeadUser(currentUser) && hasPerm(currentUser, 'task:update'))
  const isMine = task => !!currentUser?.name && assigneeNames(task).includes(currentUser.name)
  const canMove = task => canEditAll || isMine(task)
  const blockedForMe = statusBlockedFor(currentUser)
  const statusAllowedForUser = (status, task) => {
    if (blockedForMe(status, task)) return false
    if (canEditAll) return true
    if (taskAcl?.assigneeCanChangeStatus === false) return false
    if (subtaskDoneOpen(status, task)) return true
    const list = taskAcl?.assigneeStatuses
    if (!Array.isArray(list)) return true
    return list.includes(status)
  }

  // Sprint membership.
  const byId = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks])
  // Everything the board can resolve: the sprint's own tasks (its stories and their
  // sub-tasks), plus — rarely — a parent that is not in the sprint, looked up by id on
  // the server (lib/task-search.js) instead of downloading the project's whole list.
  const missingParents = useMemo(() => {
    const have = new Set(tasks.map(t => t.id))
    return [...new Set(tasks.map(t => t.parentId).filter(id => id && !have.has(id)))].join(',')
  }, [tasks])
  const parents = useTaskSearch(slug, { ids: missingParents, assignee: 'all', limit: 200 }, { enabled: !!missingParents })
  const projectById = useMemo(() => {
    const m = new Map((parents.items || []).map(t => [t.id, t]))
    for (const t of tasks) m.set(t.id, t)
    return m
  }, [parents.items, tasks])

  // Direct children *in the sprint*, whatever column they sit in — that is what the
  // "n/m sub" chip counts.
  const kidsOf = useMemo(() => {
    const m = new Map()
    for (const t of tasks) {
      if (!t.parentId || !byId.has(t.parentId)) continue
      m.set(t.parentId, [...(m.get(t.parentId) || []), t])
    }
    return m
  }, [tasks, byId])

  const hasPoints = tasks.some(t => Number.isFinite(Number(t.points)) && Number(t.points) > 0)
  const pointsOf = list => list.reduce((n, t) => n + (Number(t.points) || 0), 0)
  const sortBoard = arr => arr.slice().sort((a, b) => (a.boardOrder ?? a.order ?? 0) - (b.boardOrder ?? b.order ?? 0))

  // Only stories are cards: a sub-task is listed under the nearest sprint ancestor's
  // card (lib/subtask-status.js). A sub-task whose story is not in the sprint at all
  // still needs somewhere to be seen, so it keeps a card of its own — unmovable.
  function hostInSprint(task) {
    const seen = new Set([task.id])
    let cur = task.parentId ? projectById.get(task.parentId) : null
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (byId.has(cur.id)) return cur.id
      cur = cur.parentId ? projectById.get(cur.parentId) : null
    }
    return null
  }
  // Filters (Team / Person): a card stays when the story itself or any sub-task riding
  // on it matches, so a person's sub-task under someone else's story still shows the
  // story. View only — counts and points in the column heads follow the filter.
  const [teamFilter, setTeamFilter] = useState('')
  const [personFilter, setPersonFilter] = useState('')
  const filtering = !!(teamFilter || personFilter)
  const people = useMemo(() => {
    const set = new Set()
    for (const t of tasks) for (const n of assigneeNames(t)) set.add(n)
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [tasks])
  const taskMatches = t => (!teamFilter || (Array.isArray(t.labelIds) && t.labelIds.includes(teamFilter)))
    && (!personFilter || (personFilter === '__none' ? assigneeNames(t).length === 0 : assigneeNames(t).includes(personFilter)))
  const cardMatches = t => !filtering || taskMatches(t) || sprintSubtasks(t.id).some(i => taskMatches(i.task))
  const colTasks = status => sortBoard(tasks.filter(t => (t.status || 'todo') === status && hostInSprint(t) === null && cardMatches(t)))
  // The sprint members under a card, in tree order with depth.
  function sprintSubtasks(rootId) {
    const out = []
    const walk = (id, depth) => {
      for (const t of sortBoard(tasks.filter(x => hostInSprint(x) === id))) {
        out.push({ task: t, depth })
        walk(t.id, depth + 1)
      }
    }
    walk(rootId, 0)
    return out
  }

  // The Sub-tasks view: every sprint sub-task the filters match, in story order.
  function storyOf(task) {
    const seen = new Set([task.id])
    let cur = task
    while (cur.parentId && projectById.has(cur.parentId) && !seen.has(cur.parentId)) {
      cur = projectById.get(cur.parentId)
      seen.add(cur.id)
    }
    return cur === task ? null : cur
  }
  function subtaskItems() {
    const out = []
    for (const card of sortBoard(tasks.filter(t => hostInSprint(t) === null))) {
      for (const t of [...(card.parentId ? [card] : []), ...sprintSubtasks(card.id).map(i => i.task)]) {
        if (taskMatches(t)) out.push({ task: t, story: storyOf(t), qaNote: reworkNote(t, id => projectById.get(id))?.note || '' })
      }
    }
    return out
  }

  // Tasks live one list per version; the sprint spans them all, so each card carries
  // the version it was hydrated from and writes go to that version's route.
  // The task's own version list — the cascade rule walks parent → children there.
  function versionTasks(task) {
    const v = task.version || null
    return [...projectById.values()].filter(t => (t.version || null) === v)
  }

  function apiBaseFor(task) {
    return task.version
      ? `/api/projects/${slug}/versions/${task.version}/tasks`
      : `/api/projects/${slug}/tasks`
  }

  // Closing a story with criteria outstanding is allowed, but never by accident.
  // Mirrors the prompt the project board gives on every path into `done`.
  function confirmAcceptance(task) {
    const unmet = unmetAcceptance(task)
    if (!unmet.length) return true
    const listed = unmet.slice(0, 5).map(i => '• ' + i.text).join('\n')
    const more = unmet.length > 5 ? '\n• …and ' + (unmet.length - 5) + ' more' : ''
    return window.confirm(
      '“' + task.title + '” has ' + unmet.length + ' unmet acceptance '
      + (unmet.length === 1 ? 'criterion' : 'criteria') + ':\n\n' + listed + more
      + '\n\nMove it to Done anyway?'
    )
  }

  function moveTask(task, status) {
    if (!task || (task.status || 'todo') === status) return
    if (!canMove(task)) return
    if (!statusAllowedForUser(status, task)) {
      alert('You are not allowed to move tasks to this status.')
      return
    }
    if (needsPoints(status, task)) { alert(POINTS_NEEDED); return }
    { const open = reviewBlockers(status, task, tasks); if (open.length) { alert(subtasksOpenMessage(open)); return } }
    { const missing = hoursBlockers(status, task, tasks); if (missing.length) { alert(hoursMissingMessage(missing)); return } }
    const patch = { status }
    if (needsHours(status, task)) {
      const hours = askHours(task)
      if (hours === null) return
      patch.hours = hours
    }
    if (status === 'done' && !confirmAcceptance(task)) return
    const base = apiBaseFor(task)
    enqueue({
      url: `${base}/${task.id}`,
      method: 'PUT',
      body: patch,
      label: `Move “${task.title}” to ${columns.find(c => c.status === status)?.label || status}`,
      // Same scope string the Tasks page uses, so a card moved here is already moved
      // when the user walks over to the board.
      optimistic: statusOptimistic(versionTasks(task), task, patch, base, canEditAll),
    })
  }

  // Clicking a card opens the shared task card in place.
  function openCard(task) {
    openPeek({ slug, version: task.version || null, id: task.id, prefix: taskPrefix })
  }

  // Grab-to-pan the whole board, so a sprint with more lanes than fit is reachable
  // without hunting for the scrollbar. Cards and controls are excluded: the
  // preventDefault below would otherwise swallow a card's own dragstart.
  function onPanStart(e) {
    if (e.button !== 0) return
    if (e.target.closest('.sprint-card') || e.target.closest('button') ||
        e.target.closest('select') || e.target.closest('input') || e.target.closest('a')) return
    const wrap = wrapRef.current
    if (!wrap) return
    panState.current = {
      isPanning: true,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: wrap.scrollLeft,
      scrollTop: wrap.scrollTop,
    }
    wrap.style.cursor = 'grabbing'
    e.preventDefault()
  }

  function onPanMove(e) {
    const ps = panState.current
    if (!ps.isPanning) return
    const wrap = wrapRef.current
    if (!wrap) return
    wrap.scrollLeft = ps.scrollLeft - (e.clientX - ps.startX)
    wrap.scrollTop = ps.scrollTop - (e.clientY - ps.startY)
  }

  function onPanEnd() {
    panState.current.isPanning = false
    if (wrapRef.current) wrapRef.current.style.cursor = 'grab'
  }

  function onDragStart(e, task) {
    if (!canMove(task) || task.parentId) { e.preventDefault(); return } // only stories drag
    setDraggingId(task.id)
    e.dataTransfer.effectAllowed = 'move'
    // Firefox refuses to start a drag without payload.
    try { e.dataTransfer.setData('text/plain', task.id) } catch {}
  }

  function onDragOver(e, status) {
    if (!draggingId) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (overStatus !== status) setOverStatus(status)
  }

  function onDrop(e, status) {
    e.preventDefault()
    const task = byId.get(draggingId)
    setDraggingId(null)
    setOverStatus(null)
    if (task) moveTask(task, status)
  }

  function onDragEnd() {
    setDraggingId(null)
    setOverStatus(null)
  }

  // One card, plus whatever nests under it in this column — the same shape the
  // project board draws, so a story and its sub-tasks read the same on both.
  function renderCard(task, col, depth) {
    const d = depth || 0
    // Shown only when the parent is not drawn above this card here: either it is in
    // another column, or it was never added to the sprint. Either way it is the one
    // thing about a loose sub-task you cannot guess, and it opens on click.
    const crumbParent = d === 0 && task.parentId ? projectById.get(task.parentId) : null
    const kids = (kidsOf.get(task.id) || []).filter(k => k.status !== 'obsolete')
    const doneKids = kids.filter(k => k.status === 'done').length
    const subs = sprintSubtasks(task.id)
    const ac = acceptanceProgress(task)
    // Stories drag; a loose sub-task (story not in the sprint) only changes status
    // through its own select.
    const movable = canMove(task)
    const draggableCard = movable && !task.parentId
    const names = assigneeNames(task)
    const qaBack = reworkNote(task, id => projectById.get(id))
    // Enter / Space on the card itself opens it — not when it comes from the card's
    // status select or an avatar link inside it.
    return (
      <div key={task.id} className="sprint-card-group">
        <div
          className={`sprint-card${d > 0 ? ' sprint-card--child' : ''}${draggingId === task.id ? ' sprint-card--dragging' : ''}${movable ? '' : ' sprint-card--locked'}`}
          draggable={draggableCard}
          role="button"
          tabIndex={0}
          title={draggableCard ? 'Drag to move · click to open' : movable ? 'Click to open — set its status below' : 'Click to open — you can only move cards assigned to you'}
          onDragStart={e => onDragStart(e, task)}
          onDragEnd={onDragEnd}
          onClick={() => openCard(task)}
          onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openCard(task) } }}
          aria-label={`${task.title} — open card`}
        >
          {crumbParent && (
            <div
              className="sprint-card-crumb"
              role="button"
              tabIndex={0}
              title={`Parent: ${crumbParent.title}${byId.has(crumbParent.id) ? '' : ' (not in this sprint)'} — click to open`}
              onClick={e => { e.stopPropagation(); openCard(crumbParent) }}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openCard(crumbParent) } }}
            >
              ↳ {crumbParent.title}
            </div>
          )}
          <div className="sprint-card-top">
            {d > 0 && <span className="sprint-sub-badge" title="Sub-task">↳ sub</span>}
            {(task.seq != null || task.number) && (
              <span className="task-id-badge sprint-card-id">
                {task.seq != null ? (taskPrefix ? `${taskPrefix}-${task.seq}` : `#${task.seq}`) : `#${task.number}`}
              </span>
            )}
            {task.priority && (
              <span
                className="sprint-card-prio"
                style={{ background: PRIORITY_COLOR[task.priority] }}
                title={`${PRIORITY_LABEL[task.priority]} priority`}
              />
            )}
            {names.slice(0, 3).map(a => (
              <PersonLink key={a} name={a} title={a} className="kanban-assignee-avatar sprint-card-avatar">
                {a.charAt(0).toUpperCase()}
              </PersonLink>
            ))}
          </div>
          <div className="sprint-card-title">{task.title}</div>
          {qaBack && (
            <div className="card-qa-note" title={`${qaBack.fromStory ? 'Story sent back' : 'Sent back'} from QA by ${qaBack.by || 'QA'}: ${qaBack.note}`}>
              ↩ QA: {qaBack.note}
            </div>
          )}
          <div className="sprint-card-meta">
            {Number(task.carryOver) > 0 && (
              <span className={`carry-badge${Number(task.carryOver) > 1 ? ' carry-badge--hot' : ''}`} title={`Carried over from ${task.carryOver} earlier sprint${task.carryOver > 1 ? 's' : ''}`}>↻ {task.carryOver}</span>
            )}
            {Number(task.points) > 0 && (
              <span className="task-meta-chip" title="Story points">{Number(task.points)}p</span>
            )}
            {task.dueDate && (
              <span className={`task-meta-chip${isOverdue(task.dueDate) ? ' task-due' : ''}`}>
                {isOverdue(task.dueDate) ? '⚠ ' : ''}{formatDate(task.dueDate)}
              </span>
            )}
            {kids.length > 0 && !subs.length && (
              <span className="task-meta-chip" title="Sub-tasks in this sprint">{doneKids}/{kids.length} sub</span>
            )}
            {ac.total > 0 && (
              <span
                className={`task-meta-chip task-ac-chip${ac.met === ac.total ? ' task-ac-chip--met' : ''}`}
                title={`Acceptance criteria: ${ac.met} of ${ac.total} met`}
              >✓ {ac.met}/{ac.total}</span>
            )}
          </div>
          {movable && (
            // The keyboard and touch path to the same move — dragging is the fast
            // gesture, not the only one.
            <select
              className="sprint-card-move"
              value={task.status || 'todo'}
              onClick={e => e.stopPropagation()}
              onChange={e => { e.stopPropagation(); moveTask(task, e.target.value) }}
              aria-label={`Move “${task.title}”`}
            >
              {statusOptions(columns, task, s => !statusAllowedForUser(s, task)).map(c => (
                <option key={c.status} value={c.status}>
                  {c.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {subs.length > 0 && (
          <SubtaskList
            items={subs}
            open={openSubsFor === task.id}
            onToggle={() => setOpenSubsFor(id => (id === task.id ? null : task.id))}
            onOpen={openCard}
            onSetStatus={(t, status) => moveTask(t, status)}
            canSet={canMove}
            statusAllowed={statusAllowedForUser}
            label={t => (t.seq != null ? (taskPrefix ? `${taskPrefix}-${t.seq}` : `#${t.seq}`) : '')}
          />
        )}
      </div>
    )
  }

  if (!tasks.length) return null

  const allCards = tasks.filter(t => hostInSprint(t) === null)
  const subItems = subtaskView ? subtaskItems() : []
  const subTotal = tasks.filter(t => t.parentId).length
  const shownCards = filtering ? allCards.filter(cardMatches).length : allCards.length

  return (
    <>
    <div className="sprint-filter-bar">
      <CardsSwitch value={cardsView} onChange={chooseCards} />
      <select className="form-input filter-select" value={teamFilter} onChange={e => setTeamFilter(e.target.value)} aria-label="Filter by team">
        <option value="">All teams</option>
        {TEAMS.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
      <select className="form-input filter-select" value={personFilter} onChange={e => setPersonFilter(e.target.value)} aria-label="Filter by person">
        <option value="">Everyone</option>
        {currentUser?.name && people.includes(currentUser.name) && <option value={currentUser.name}>Me ({currentUser.name})</option>}
        {people.filter(n => n !== currentUser?.name).map(n => <option key={n} value={n}>{n}</option>)}
        <option value="__none">Unassigned</option>
      </select>
      {filtering && (
        <>
          <span className="sprint-filter-count" role="status">{subtaskView ? `${subItems.length} of ${subTotal} sub-task${subTotal === 1 ? '' : 's'}` : `${shownCards} of ${allCards.length} ${allCards.length === 1 ? 'story' : 'stories'}`}</span>
          <button className="btn-ghost epic-btn-sm" onClick={() => { setTeamFilter(''); setPersonFilter('') }}>Clear</button>
        </>
      )}
      <div className="sprint-board-settings">
        <MoreMenu
          text="⚙ Board settings"
          label="Sprint board settings"
          items={[
            { label: 'Board columns', onClick: columnEditor.open, hidden: !canEditColumns },
            { label: 'Show or hide columns, sprint length', onClick: () => setShowSprintSettings(true), hidden: !canManage },
          ]}
        />
      </div>
    </div>
    {!subtaskView && filtering && shownCards === 0 && (
      <div className="sprint-filter-empty">No story in this sprint matches these filters.</div>
    )}
    {subtaskView ? (
      <SubtaskBoard
        items={subItems}
        columns={columns}
        label={t => (t.number ? `#${t.number}` : t.seq != null ? (taskPrefix ? `${taskPrefix}-${t.seq}` : `#${t.seq}`) : '')}
        filtering={filtering}
        canSet={canMove}
        statusAllowed={statusAllowedForUser}
        onMove={moveTask}
        onOpen={openCard}
        hidden={hidden}
      />
    ) : (
    <div
      ref={wrapRef}
      className="sprint-board-wrap"
      onMouseDown={onPanStart}
      onMouseMove={onPanMove}
      onMouseUp={onPanEnd}
      onMouseLeave={onPanEnd}
    >
      <div className="sprint-board">
        {boardColumns.map(col => {
          const cards = colTasks(col.status)
          // A story's points include the sub-tasks riding on it.
          const pts = pointsOf([...cards, ...cards.flatMap(c => sprintSubtasks(c.id).map(i => i.task))])
          return (
            <div
              key={col.status}
              className={`sprint-col${overStatus === col.status ? ' sprint-col--over' : ''}`}
              style={{ '--status-color': col.color }}
              onDragOver={e => onDragOver(e, col.status)}
              onDrop={e => onDrop(e, col.status)}
            >
              <div className="sprint-col-head">
                <span className="kanban-column-dot" style={{ background: col.color }} />
                <span className="sprint-col-title">{col.label}</span>
                <span className="sprint-col-count">{cards.length}</span>
                {hasPoints && pts > 0 && <span className="sprint-col-pts">{pts}p</span>}
                {hidden.has(col.status) && col.status !== 'backlog' && (
                  <span className="sprint-col-hidden" title="Hidden in the sprint settings — shown while a story is in it">hidden</span>
                )}
              </div>
              <div className="sprint-col-cards">
                {cards.length === 0 && <p className="sprint-col-empty">—</p>}
                {cards.map(task => renderCard(task, col, 0))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
    )}

    {columnEditor.dialogs}
    {showSprintSettings && <CadenceModal slug={slug} onClose={() => setShowSprintSettings(false)} />}
    {peek}
    </>
  )
}
