import { ChevronRight } from 'lucide-react'
import { useState, useEffect, useRef, useMemo, useDeferredValue, createContext, useContext } from 'react'
import { isLeadUser, statusBlockedFor, subtaskDoneOpen } from '../lib/roles'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'
import { needsHours, askHours, hoursBlockers, hoursMissingMessage } from '../lib/subtask-hours'
import { reviewBlockers, subtasksOpenMessage } from '../lib/review-gate'
import { apiFetch } from '../lib/api-fetch'
import { enqueue } from '../lib/submit-queue'
import { taskDraft, taskCreateBody } from '../lib/task-draft'
import { hasPerm, isSuperAdmin, canAddUnder } from '../lib/client-permissions'
import TaskForm, { blankForm } from './TaskForm'
import { useEpics, epicMap, epicIdsOf } from '../lib/epics'
import TaskContextMenu from './TaskContextMenu'
import TaskHistoryModal from './TaskHistoryModal'
import PersonLink from './PersonLink'
import FilterSidebar, { SidebarSection, SidebarCheckList } from './FilterSidebar'
import { useColumns, columnsWithTaskStatuses, labelForStatus } from '../lib/kanban-columns'
import { useCategories, categoriesWithTaskValues, categoryMap, effectiveCategory, taskIndex } from '../lib/categories'
import CategoryManager from './CategoryManager'
import TaskMiniBoard from './TaskMiniBoard'
import { taskShareLink, copyText } from '../lib/task-link'
import { withRev, assigneesUrl } from '../lib/config-cache'
import { statusOptions } from '../lib/subtask-status'
import MoreMenu from './MoreMenu'
import { reworkNote } from '../lib/qa-note'
import MoveVersionModal from './MoveVersionModal'
import { useTaskPeek } from './TaskPeekModal'
import { commentCount, mentionedNames } from '../lib/task-comments'
import SprintSelect from './SprintSelect'
import { useSprintIndex } from '../lib/sprints'

// Every task under a tree node (buildTree's children), for the QA Review gate.
const descendantsOf = n => (n.children || []).flatMap(c => [c, ...descendantsOf(c)])

// Tree-wide actions for every row: open the full task card, the sprint index (which
// open sprint holds each story), and the "Add to sprint" picker.
const TreeCtx = createContext({ openTask: () => {}, sprintIdx: { byStory: {}, canManage: false, canPlan: false }, openSprint: () => {}, openHistory: () => {} })

// Opens "Move to version…" for a story row; null when the tree has no versions to offer.
const MoveVersionCtx = createContext(null)

// Statuses come from the kanban columns, so a column added on the board shows up here
// too. Built-in ones keep their globals.css pill class; custom ones are coloured inline.
const STATUS_CLASS = {
  'backlog': 'backlog', 'todo': 'todo', 'in-progress': 'in-progress',
  'in-review': 'review', 'review': 'review', 'blocked': 'blocked', 'done': 'done',
}

function statusPillProps(status, color) {
  const cls = STATUS_CLASS[status]
  if (cls) return { className: `task-status ${cls}` }
  const c = color || '#64748b'
  return { className: 'task-status', style: { background: c, borderColor: c } }
}

const PRIORITY_ORDER = ['critical', 'high', 'medium', 'low']
const PRIORITY_COLOR = { low: '#64748b', medium: '#f59e0b', high: '#dc2626', critical: '#9f1239' }
const PRIORITY_LABEL = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' }

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Format an ISO date string (YYYY-MM-DD) as "Jan 3, 2026". Falls back to raw value if unparseable.
function formatDate(v) {
  if (!v) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v)
  if (!m) return v
  const [, y, mo, d] = m
  return `${MONTH_ABBR[+mo - 1]} ${+d}, ${y}`
}

// "15 Nov" this year, "15 Nov 2027" otherwise — fits the Due column.
function shortDate(v) {
  if (!v) return ''
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00`)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })
}

function getInitials(name) {
  if (!name) return '?'
  return name.split(' ').filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase()
}

const AVATAR_THEMES = [
  { bg: 'rgba(124,58,237,.13)',  color: '#7c3aed', border: 'rgba(124,58,237,.28)' },
  { bg: 'rgba(29,78,216,.13)',   color: '#1d4ed8', border: 'rgba(29,78,216,.28)' },
  { bg: 'rgba(5,150,105,.13)',   color: '#059669', border: 'rgba(5,150,105,.28)' },
  { bg: 'rgba(217,119,6,.13)',   color: '#d97706', border: 'rgba(217,119,6,.28)' },
  { bg: 'rgba(220,38,38,.13)',   color: '#dc2626', border: 'rgba(220,38,38,.28)' },
  { bg: 'rgba(8,145,178,.13)',   color: '#0891b2', border: 'rgba(8,145,178,.28)' },
  { bg: 'rgba(79,70,229,.13)',   color: '#4f46e5', border: 'rgba(79,70,229,.28)' },
  { bg: 'rgba(180,83,9,.13)',    color: '#b45309', border: 'rgba(180,83,9,.28)' },
]

function nameToAvatarTheme(name) {
  if (!name) return AVATAR_THEMES[0]
  let h = 0
  for (let i = 0; i < name.length; i++) h = name.charCodeAt(i) + ((h << 5) - h)
  return AVATAR_THEMES[Math.abs(h) % AVATAR_THEMES.length]
}

function getDescendantStats(node) {
  let total = 0, done = 0
  function walk(n) {
    // Obsolete sub-tasks are neither open nor done (lib/obsolete.js).
    n.children?.forEach(c => { if (c.status !== 'obsolete') { total++; if (c.status === 'done') done++ } walk(c) })
  }
  walk(node)
  return { total, done }
}

function taskTimestamp(t) {
  const d = t.createdAt ? new Date(t.createdAt).getTime() : NaN
  if (!Number.isNaN(d)) return d
  return Number.isFinite(Number(t.seq)) ? Number(t.seq) : 0
}

const TASK_COMPARATORS = {
  order: (a, b) => a.order - b.order,
  newest: (a, b) => taskTimestamp(b) - taskTimestamp(a),
  oldest: (a, b) => taskTimestamp(a) - taskTimestamp(b),
}

function buildTree(tasks, sortBy = 'order') {
  const byId = {}
  const roots = []
  tasks.forEach(t => { byId[t.id] = { ...t, children: [] } })
  tasks.forEach(t => {
    if (t.parentId && byId[t.parentId]) byId[t.parentId].children.push(byId[t.id])
    else roots.push(byId[t.id])
  })
  const cmp = TASK_COMPARATORS[sortBy] || TASK_COMPARATORS.order
  function sort(nodes) {
    nodes.sort(cmp)
    nodes.forEach(n => sort(n.children))
  }
  sort(roots)
  return roots
}

// Build a pruned tree of the matched tasks plus every ancestor needed to reach
// them, so a matched child is always shown under its parent, plus every
// ancestor of a matched task so a matched child renders under its parent path.
// A matched parent does NOT drag in unmatched children — a person search surfaces
// only the tasks that person is actually on.
// Tasks that did not themselves match are flagged `__context` for dimmed display.
function buildFilteredTree(allTasks, matched, sortBy = 'order') {
  const byId = {}
  allTasks.forEach(t => { byId[t.id] = t })
  const matchedIds = new Set(matched.map(t => t.id))
  const includeIds = new Set(matchedIds)
  matched.forEach(t => {
    let pid = t.parentId
    while (pid && byId[pid] && !includeIds.has(pid)) {
      includeIds.add(pid)
      pid = byId[pid].parentId
    }
  })
  const included = allTasks
    .filter(t => includeIds.has(t.id))
    .map(t => ({ ...t, __context: !matchedIds.has(t.id) }))
  return buildTree(included, sortBy)
}


function flattenForBoard(nodes, inherited) {
  const out = []
  for (const n of (nodes || [])) {
    const category = n.category || inherited || ''
    out.push({ task: n, category })
    if (n.children?.length) out.push(...flattenForBoard(n.children, category))
  }
  return out
}

function TaskNode({ node, rootId = null, apiBase, onRefresh, depth = 0, assignees = [], currentUser, dnd, taskAcl, taskPrefix, onContextMenu, columns = [], categories = [], catById = {}, inheritedCategory = '', inheritedQa = null, labels = [], focusId, expandSignal, epics = [], epicById = {} }) {
  const [expanded, setExpanded] = useState(true)
  const [copied, setCopied] = useState(false)
  const rowRef = useRef(null)
  const isFocused = focusId === node.id
  const [editing, setEditing] = useState(false)
  const [addingChild, setAddingChild] = useState(false)
  const [localStatus, setLocalStatus] = useState(node.status)
  const [showBoard, setShowBoard] = useState(false)
  const openMoveVersion = useContext(MoveVersionCtx)
  const tree = useContext(TreeCtx)

  useEffect(() => { setLocalStatus(node.status) }, [node.status])

  // Collapse/expand all broadcasts a bumped counter; `n` (not `value`) is the dep so
  // hitting the same button twice still re-applies to rows toggled since.
  useEffect(() => {
    if (!expandSignal) return
    setExpanded(expandSignal.value)
  }, [expandSignal?.n])

  // Ancestors render expanded by default, so by the time the target row mounts it is
  // already on screen and can be scrolled to.
  useEffect(() => {
    if (!isFocused || !rowRef.current) return
    rowRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [isFocused])

  async function copyLink() {
    if (!(await copyText(taskShareLink(node.id)))) return
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  // A card in the inline board is a task that already has its own row further
  // down the list, so opening it means jumping to that row rather than raising a
  // second copy of the same detail panel. Expand first: a collapsed subtree has
  // no row in the DOM to scroll to.
  function revealTask(task) {
    setExpanded(true)
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`)
      if (!el) return
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      el.classList.add('task-row--pinged')
      setTimeout(() => el.classList.remove('task-row--pinged'), 1400)
    })
  }

  const nodeAssignees = Array.isArray(node.assignees) ? node.assignees : (node.assignee ? [node.assignee] : [])

  const isMine = !!currentUser?.name && nodeAssignees.some(a => (typeof a === 'object' ? a?.name : a) === currentUser.name)
  // Capability gates, keyed to real permissions (superadmin + subadmins).
  const canEdit = hasPerm(currentUser, 'task:update')   // full edit / assign / reorder
  // Add sub-task. A regular user adds children only — see lib/task-nesting.js.
  const canCreate = hasPerm(currentUser, 'task:create') && canAddUnder(currentUser, node)
  const canDelete = isSuperAdmin(currentUser) // superadmin only, by policy
  // Regular users (assignees) may still change the status of their own tasks.
  const canChangeStatus = canEdit || isMine
  // Global superadmin blocklist: statuses a regular user may never set (any project).
  // Leads (admin, manager, team lead) are exempt. Mirrors isPrivileged() on the server.
  const isPriv = isLeadUser(currentUser)
  const blockedForMe = statusBlockedFor(currentUser)
  // Project ACL: which statuses a non-admin assignee may set (task:update unrestricted).
  // `task` defaults to this row; Done stays open on a sub-task (lib/roles.js).
  const statusAllowed = (status, task = node) => {
    if (!isPriv && blockedForMe(status, task)) return false
    if (canEdit) return true
    if (taskAcl?.assigneeCanChangeStatus === false) return false
    if (subtaskDoneOpen(status, task)) return true
    const list = taskAcl?.assigneeStatuses
    if (!Array.isArray(list)) return true
    return list.includes(status)
  }

  const hasChildren = node.children && node.children.length > 0

  function enqueueUpdate(patch, label) {
    enqueue({
      url: `${apiBase}/${node.id}`,
      method: 'PUT',
      body: patch,
      label,
      optimistic: { entity: 'task', op: 'update', scope: apiBase, id: node.id, patch },
    })
  }

  function setStatus(next) {
    if (!canChangeStatus || next === localStatus) return
    if (!statusAllowed(next)) { alert('You are not allowed to set this status.'); return }
    if (needsPoints(next, node)) { alert(POINTS_NEEDED); return }
    { const open = reviewBlockers(next, node, descendantsOf(node)); if (open.length) { alert(subtasksOpenMessage(open)); return } }
    { const missing = hoursBlockers(next, node, descendantsOf(node)); if (missing.length) { alert(hoursMissingMessage(missing)); return } }
    const patch = { status: next }
    if (needsHours(next, node)) {
      const hours = askHours(node)
      if (hours === null) return
      patch.hours = hours
    }
    setLocalStatus(next)
    enqueueUpdate(patch, `Set “${node.title}” to ${next}`)
  }


  // Board cards carry label chips, and a card only holds label *ids*.
  const labelById = Object.fromEntries(labels.map(l => [l.id, l]))

  function handleSaveEdit(form) {
    enqueueUpdate({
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
      ...(node.parentId && 'hours' in form ? { hours: form.hours === '' || form.hours == null ? null : Number(form.hours) } : {}),
      labelIds: form.labelIds || [],
      // Stories only — a sub-task is in its story's epics (the server enforces it).
      ...(node.parentId ? {} : { epicIds: Array.isArray(form.epicIds) ? form.epicIds : [] }),
      // Present only when edited (TaskForm drops unchanged story fields).
      ...('userStory' in form ? { userStory: form.userStory } : {}),
      ...('acceptance' in form ? { acceptance: form.acceptance } : {}),
    }, `Save “${form.title}”`)
    setEditing(false)
  }

  // Deliberately NOT queued. The server is the only thing that knows whether a task ID
  // number is already taken, and the user has to be told before the dialog closes.
  async function handleEditId() {
    const input = window.prompt(`Set task ID number for "${node.title}".\nCurrent: ${taskPrefix}-${node.seq}\nIDs are unique per project and won't change unless edited here.`, String(node.seq ?? ''))
    if (input == null) return
    const n = parseInt(input.trim(), 10)
    if (!Number.isInteger(n) || n < 1) { window.alert('Enter a positive whole number.'); return }
    if (n === node.seq) return
    const res = await apiFetch(`${apiBase}/${node.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: n }),
    })
    if (!res.ok) {
      let msg = 'Could not update task ID.'
      try { msg = (await res.json()).error || msg } catch {}
      window.alert(msg)
      return
    }
    onRefresh()
  }

  function handleDelete() {
    const childCount = countDescendants(node)
    const msg = childCount > 0
      ? `Delete "${node.title}" and its ${childCount} sub-task(s)?`
      : `Delete "${node.title}"?`
    if (!confirm(msg)) return
    enqueue({
      url: `${apiBase}/${node.id}`,
      method: 'DELETE',
      label: `Delete “${node.title}”`,
      optimistic: { entity: 'task', op: 'delete', scope: apiBase, id: node.id },
    })
  }

  function handleArchive() {
    const childCount = countDescendants(node)
    // Only this task is archived. buildTree() re-roots orphaned children, so its
    // sub-tasks stay on the board rather than disappearing with the parent.
    const msg = childCount > 0
      ? `Archive "${node.title}"? Its ${childCount} sub-task(s) stay on the list as top-level tasks.`
      : `Archive "${node.title}"?`
    if (!confirm(msg)) return
    enqueueUpdate({ archived: true, archivedAt: new Date().toISOString() }, `Archive “${node.title}”`)
  }

  function handleAddChild(form, { keepOpen } = {}) {
    const draft = taskDraft({ ...form, parentId: node.id, numberOverride: form.numberOverride || null })
    enqueue({
      url: apiBase,
      method: 'POST',
      body: taskCreateBody(draft),
      label: `Add sub-task “${draft.title}”`,
      optimistic: { entity: 'task', op: 'create', scope: apiBase, data: draft },
    })
    if (!keepOpen) setAddingChild(false)
    setExpanded(true)
  }

  // A sub-task starts life Not started, looking like its parent — same priority, owners and
  // deadline — so the common case is title-then-Enter.
  function childDefaults() {
    return {
      ...blankForm(),
      // Not the parent's column: starting needs hours (lib/subtask-hours.js).
      status: 'todo',
      priority: node.priority || 'medium',
      assignees: nodeAssignees.map(a => (typeof a === 'object' ? a.name : a)),
      dueDate: node.dueDate || '',
      // Labels are mandatory on create, so a sub-task starts with its parent's
      // rather than making you re-pick the same ones on every nested row.
      labelIds: Array.isArray(node.labelIds) ? [...node.labelIds] : [],
    }
  }

  // Reorder swaps `order` with a sibling the client does not hold a reference to, so
  // there is no descriptor to replay — the move shows up when the queued PATCH lands
  // and tasks.js refetches. Still off the click path.
  function handleMove(direction) {
    enqueue({
      url: `${apiBase}/${node.id}`,
      method: 'PATCH',
      body: { direction },
      label: `Move “${node.title}” ${direction}`,
    })
  }

  const column = columns.find(c => c.status === localStatus)
  const statusLabel = column?.label || labelForStatus(localStatus) || 'To Do'
  const statusPill = statusPillProps(localStatus, column?.color)

  // Own category wins; otherwise the task shows what it inherits from the nearest
  // ancestor that set one. Sub-tasks are deliberately left blank rather than
  // stamped with the parent's value — that way re-categorising a story carries its
  // whole subtree instead of stranding children on the old rail.
  const ownCategory = node.category || ''
  const effCategory = ownCategory || inheritedCategory
  // Sent back from QA: a story in Rework shows its note; its sub-tasks inherit it.
  const qaBack = reworkNote(node, () => null) || inheritedQa
  const catDef = effCategory ? catById[effCategory] : null

  // Every descendant of this story, flattened, each carrying the category it
  // actually lands in — its own if set, otherwise the nearest ancestor's. The
  // board is one level deep no matter how deep the tree is, so a sub-sub-task
  // still shows up in a rail instead of vanishing.
  const boardCards = showBoard ? flattenForBoard(node.children, effCategory) : []

  const { total: descTotal, done: descDone } = hasChildren ? getDescendantStats(node) : { total: 0, done: 0 }

  const dropZone = dnd?.dropTarget?.id === node.id ? dnd.dropTarget.zone : null

  // The tree number only says something the ID column doesn't for sub-tasks (1.2)
  // and hand-set overrides; on a story it would just repeat the ID.
  const showNumber = !!node.number && (!!node.parentId || !!node.numberOverride || node.seq == null)
  const nodeEpics = node.parentId ? [] : epicIdsOf(node)
  const nodeLabels = (Array.isArray(node.labelIds) ? node.labelIds : []).map(lid => labelById[lid]).filter(Boolean)
  // A sub-task is in its story's sprint.
  const storySprint = tree.sprintIdx.byStory[rootId || node.id] || null
  const hasMeta = nodeEpics.length > 0 || nodeLabels.length > 0 || effCategory || (hasChildren && descTotal > 0)
    || commentCount(node) > 0 || Number(node.carryOver) > 0
  const dueTone = (() => {
    if (!node.dueDate || localStatus === 'done' || localStatus === 'obsolete') return null
    const d = new Date(); const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const due = String(node.dueDate).slice(0, 10)
    if (due < today) return 'late'
    const soon = new Date(d.getTime() + 2 * 86400000)
    const soonIso = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}`
    return due <= soonIso ? 'soon' : null
  })()

  return (
    <div className={`task-node${node.__context ? ' task-node--context' : ''}`} style={{ '--depth': depth }} data-depth={depth} data-group={hasChildren ? 'true' : undefined}>
      <div
        ref={rowRef}
        data-task-id={node.id}
        className={`task-row task-row--${localStatus}${localStatus === 'done' || localStatus === 'obsolete' ? ' task-row-done' : ''}${dropZone ? ` task-row--drop-${dropZone}` : ''}${isFocused ? ' task-row--focused' : ''}`}
        onContextMenu={onContextMenu ? e => onContextMenu(e, node) : undefined}
        draggable={!!dnd}
        onDragStart={dnd ? e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', node.id); dnd.onDragStart(node.id) } : undefined}
        onDragOver={dnd ? e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; const r = e.currentTarget.getBoundingClientRect(); const rel = (e.clientY - r.top) / r.height; dnd.onDragOver(node.id, rel < 0.28 ? 'before' : rel > 0.72 ? 'after' : 'child') } : undefined}
        onDrop={dnd ? e => { e.preventDefault(); dnd.onDrop(node.id) } : undefined}
        onDragEnd={dnd ? dnd.onDragEnd : undefined}
      >
        <div className="tl-cell tl-cell-id">
          {!node.parentId && node.seq != null && (canEdit ? (
            <button
              type="button"
              className="tl-id tl-id--editable"
              title="Click to edit task ID"
              aria-label={`Task ID ${taskPrefix ? `${taskPrefix}-${node.seq}` : `#${node.seq}`} — edit`}
              onClick={handleEditId}
            >{taskPrefix ? `${taskPrefix}-${node.seq}` : `#${node.seq}`}</button>
          ) : (
            <span className="tl-id" title="Task ID">{taskPrefix ? `${taskPrefix}-${node.seq}` : `#${node.seq}`}</span>
          ))}
        </div>
        {/* Title cell: tree controls, number, title and its context on one line. */}
        <div className="task-row-left tl-cell-title">
          {dnd && <span className="task-drag-handle" title="Drag to reorder or nest" aria-hidden="true">⠿</span>}
          <button
            className="task-expand-btn"
            onClick={() => setExpanded(v => !v)}
            style={{ visibility: hasChildren ? 'visible' : 'hidden' }}
            title={expanded ? 'Collapse sub-tasks' : 'Expand sub-tasks'}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} sub-tasks of ${node.title}`}
            aria-expanded={hasChildren ? expanded : undefined}
            tabIndex={hasChildren ? undefined : -1}
          >
            <ChevronRight className={`chev${expanded ? ' is-open' : ''}`} aria-hidden="true" />
          </button>
          <div className="tl-title-block">
              {showNumber && (
                <span className="task-number" title={node.autoNumber !== node.number ? `Auto: ${node.autoNumber}` : 'Position in the tree'}>
                  {node.number}
                </span>
              )}
              <button
                type="button"
                className="task-title task-title--clickable tl-title"
                onClick={() => tree.openTask(node)}
                title="Open details"
              >
                {node.title}
              </button>
              {node.__context && <span className="task-context-tag" title="Shown as parent context">parent</span>}
            {hasMeta && (
              <div className="tl-meta">
                {nodeEpics.map(eid => (
                  <span key={eid} className="tl-epic" style={{ '--status-color': epicById[eid]?.color || '#94a3b8' }} title={`Epic: ${epicById[eid]?.name || 'Unknown epic'}`}>
                    <span className="tl-epic-name">{epicById[eid]?.name || 'Unknown epic'}</span>
                  </span>
                ))}
                {nodeLabels.map(l => (
                  <span key={l.id} className="tl-label" style={{ '--status-color': l.color || '#94a3b8' }} title={`Team: ${l.name}`}>{l.name}</span>
                ))}
                {effCategory && (
                  <span
                    className={`task-cat-chip${ownCategory ? '' : ' task-cat-chip--inherited'}${catDef ? '' : ' task-cat-chip--orphan'}`}
                    style={catDef ? (ownCategory ? { background: catDef.color } : { color: catDef.color, borderColor: catDef.color }) : undefined}
                    title={ownCategory ? 'Category' : `Inherited from a parent task`}
                  >
                    {catDef?.name || effCategory}
                  </span>
                )}
                {hasChildren && descTotal > 0 && (
                  <span className={`tl-progress${descDone === descTotal ? ' tl-progress--complete' : ''}`} title={`${descDone} of ${descTotal} sub-tasks done`}>
                    <span className="tl-progress-bar"><span style={{ width: `${Math.round((descDone / descTotal) * 100)}%` }} /></span>
                    {descDone}/{descTotal}
                  </span>
                )}
                {commentCount(node) > 0 && (
                  <button type="button" className="tl-meta-item tl-meta-btn" title={`${commentCount(node)} comment${commentCount(node) === 1 ? '' : 's'} — open`} aria-label={`${commentCount(node)} comment${commentCount(node) === 1 ? '' : 's'} — open ${node.title}`} onClick={() => tree.openTask(node)}><span aria-hidden="true">💬</span> {commentCount(node)}</button>
                )}
                {Number(node.carryOver) > 0 && (
                  <span className="tl-meta-item tl-meta-item--warn" title="Sprints this story was carried through">↻ {node.carryOver}</span>
                )}
              </div>
            )}
            {qaBack && localStatus !== 'done' && (
              <div className="card-qa-note tl-qa-note" title={`${qaBack.fromStory || node.parentId ? 'Story sent back' : 'Sent back'} from QA by ${qaBack.by || 'QA'}: ${qaBack.note}`}>
                ↩ QA: {qaBack.note}
              </div>
            )}
          </div>
        </div>

        {/* Status — changeable right here by whoever may change it. */}
        <div className="tl-cell tl-cell-status">
          {canChangeStatus ? (
            <select
              className="tl-status"
              style={{ '--status-color': column?.color || '#94a3b8' }}
              value={localStatus}
              onChange={e => setStatus(e.target.value)}
              aria-label={`Status of ${node.title}`}
            >
              {statusOptions(columns, node, s => !statusAllowed(s)).map(c => <option key={c.status} value={c.status}>{c.label}</option>)}
            </select>
          ) : (
            <span className="tl-status tl-status--static" style={{ '--status-color': column?.color || '#94a3b8' }}>{statusLabel}</span>
          )}
        </div>

        <div className="tl-cell tl-cell-sprint">
          {storySprint
            ? <span className={`tl-sprint${node.parentId ? ' tl-sprint--via' : storySprint.status === 'active' ? ' tl-sprint--active' : ''}`} title={`${storySprint.name}${storySprint.status === 'active' ? ' (active)' : ' (planned)'}${node.parentId ? ' — via its story' : ''}`}>{storySprint.name}</span>
            : <span className="tl-empty">—</span>}
        </div>

        <div className="tl-cell tl-cell-priority">
          <span className={`tl-priority tl-priority--${node.priority || 'medium'}`} title={`${PRIORITY_LABEL[node.priority || 'medium']} priority`}>
            <span className="tl-priority-dot" style={{ background: PRIORITY_COLOR[node.priority || 'medium'] }} aria-hidden="true" />
            {PRIORITY_LABEL[node.priority || 'medium']}
          </span>
        </div>

        <div className="tl-cell tl-cell-points" title={node.parentId && node.hours ? 'Hours' : 'Story points'}>
          {node.parentId && node.hours ? <span className="tl-points">{node.hours}h</span> : node.points != null && node.points !== '' ? <span className="tl-points">{node.points}</span> : <span className="tl-empty">—</span>}
        </div>

        <div className="tl-cell tl-cell-people">
          {nodeAssignees.length === 0 ? <span className="tl-empty" title="No one assigned">—</span> : (
            <span className="tl-avatars" title={nodeAssignees.map(a => (typeof a === 'object' ? a.name : a)).join(', ')}>
              {nodeAssignees.slice(0, 3).map((a, i) => {
                const label = typeof a === 'object' ? a.name : a
                const theme = nameToAvatarTheme(label)
                return (
                  <PersonLink key={label ?? i} name={label} title={label} className="task-assignee-avatar tl-avatar" style={{ background: theme.bg, color: theme.color, borderColor: theme.border }}>
                    {getInitials(label)}
                  </PersonLink>
                )
              })}
              {nodeAssignees.length > 3 && <span className="tl-avatar tl-avatar--more">+{nodeAssignees.length - 3}</span>}
            </span>
          )}
        </div>

        <div className="tl-cell tl-cell-due">
          {node.dueDate ? (
            <span className={`tl-due${dueTone ? ` tl-due--${dueTone}` : ''}`} title={node.startDate ? `Start ${formatDate(node.startDate)} · Due ${formatDate(node.dueDate)}` : 'Due date'}>
              {shortDate(node.dueDate)}
            </span>
          ) : <span className="tl-empty">—</span>}
        </div>


        <div className="task-row-actions tl-actions">
          <MoreMenu
            label={`More actions for ${node.title}`}
            items={[
              { label: 'Open details', onClick: () => tree.openTask(node) },
              // Stories only; needs project:update or sprint:plan (server/api/projects/[slug]/sprint.js).
              { label: storySprint ? 'Move to another sprint…' : 'Add to sprint…', onClick: () => tree.openSprint(node), hidden: !(tree.sprintIdx.canPlan && !node.parentId && !node.archived) },
              { label: 'Edit', onClick: () => { setEditing(v => !v); setAddingChild(false) }, hidden: !canEdit },
              { label: 'Add sub-task', onClick: () => { setAddingChild(true); setEditing(false); setExpanded(true) }, hidden: !canCreate },
              { label: copied ? 'Link copied' : 'Copy link', onClick: copyLink },
              { label: showBoard ? 'Hide story board' : 'Show story board', onClick: () => setShowBoard(v => !v), hidden: !hasChildren },
              // Comments live in the task card (TaskPeekModal) — anyone who can open it may comment.
              { label: 'Comments', onClick: () => tree.openTask(node) },
              { label: 'Activity / history', onClick: () => tree.openHistory(node) },
              { label: 'Move up', onClick: () => handleMove('up'), hidden: !(canEdit && dnd) },
              { label: 'Move down', onClick: () => handleMove('down'), hidden: !(canEdit && dnd) },
              // Stories only (sub-tasks ride along); leads only — server/api/projects/[slug]/move-story.js.
              { label: 'Move to version…', onClick: () => openMoveVersion(node), hidden: !(openMoveVersion && !node.parentId && canEdit && isPriv) },
              { label: 'Archive', onClick: handleArchive, hidden: !canEdit },
              { label: 'Delete', onClick: handleDelete, danger: true, hidden: !canDelete },
            ]}
          />
        </div>
      </div>

      {showBoard && (
        <div className="mini-board-wrap">
          <TaskMiniBoard
            cards={boardCards}
            columns={columns}
            categories={categories}
            taskPrefix={taskPrefix}
            storyTitle={node.title}
            labelById={labelById}
            onOpen={revealTask}
          />
        </div>
      )}

      {editing && (
        <div className="task-inline-form">
          <TaskForm
            isSubtask={!!node.parentId}
            editing
            initial={{
              title: node.title,
              description: node.description || '',
              status: localStatus,
              priority: node.priority || 'medium',
              category: ownCategory,
              assignees: nodeAssignees,
              startDate: node.startDate || '',
              dueDate: node.dueDate || '',
              numberOverride: node.numberOverride || '',
              points: node.points == null ? '' : String(node.points),
              hours: node.hours == null ? '' : String(node.hours),
              labelIds: Array.isArray(node.labelIds) ? node.labelIds : [],
              epicIds: epicIdsOf(node),
              userStory: node.userStory || null,
              acceptance: Array.isArray(node.acceptance) ? node.acceptance : [],
            }}
            onSave={handleSaveEdit}
            onCancel={() => setEditing(false)}
            epics={epics}
            showEpic={!node.parentId}
            label="Update"
            assignees={assignees}
            columns={columns}
            categories={categories}
            inheritedCategory={inheritedCategory}
            labels={labels}
          />
        </div>
      )}


      {addingChild && (
        <div className="task-inline-form task-inline-form--sub">
          <TaskForm
            isSubtask
            isNew
            initial={childDefaults()}
            onSave={handleAddChild}
            onCancel={() => setAddingChild(false)}
            label="Add"
            assignees={assignees}
            showCreator
            currentUser={currentUser}
            quickAdd
            allowAddAnother
            columns={columns}
            categories={categories}
            inheritedCategory={effCategory}
            labels={labels}
          />
        </div>
      )}


      {expanded && hasChildren && (
        <div className="task-children">
          {node.children.map(child => (
            <TaskNode key={child.id} node={child} rootId={rootId || node.id} apiBase={apiBase} onRefresh={onRefresh} depth={depth + 1} assignees={assignees} currentUser={currentUser} dnd={dnd} taskAcl={taskAcl} taskPrefix={taskPrefix} onContextMenu={onContextMenu} columns={columns} categories={categories} catById={catById} inheritedCategory={effCategory} inheritedQa={qaBack} labels={labels} focusId={focusId} expandSignal={expandSignal} epics={epics} epicById={epicById} />
          ))}
        </div>
      )}
    </div>
  )
}

// Column titles for the list. Same grid as .task-row (see .tl-* in globals.css).
function ListHead() {
  return (
    <div className="tl-head" aria-hidden="true">
      <span className="tl-cell tl-cell-id">ID</span>
      <span className="tl-cell-title">Task</span>
      <span className="tl-cell tl-cell-status">Status</span>
      <span className="tl-cell tl-cell-sprint">Sprint</span>
      <span className="tl-cell tl-cell-priority">Priority</span>
      <span className="tl-cell tl-cell-points">Pts</span>
      <span className="tl-cell tl-cell-people">People</span>
      <span className="tl-cell tl-cell-due">Due</span>
      <span className="tl-actions" />
    </div>
  )
}

function countDescendants(node) {
  let count = 0
  function walk(n) { n.children?.forEach(c => { count++; walk(c) }) }
  walk(node)
  return count
}

export default function TaskTree({ tasks, apiBase, slug, onRefresh, currentUser, taskAcl, taskPrefix, focusTaskId, version = null, versions = [], onFiltersChange, dueDateOptions }) {
  const [moveTask, setMoveTask] = useState(null)
  const sprintIdx = useSprintIndex(slug)
  const [peek, openPeek] = useTaskPeek(onRefresh)
  const [sprintTask, setSprintTask] = useState(null)
  const [historyTask, setHistoryTask] = useState(null)
  const treeCtx = useMemo(() => ({
    openTask: n => openPeek({ slug, version, id: n.id, prefix: taskPrefix }),
    sprintIdx,
    openSprint: setSprintTask,
    // Activity was reachable only by right-click; the row ⋯ menu offers it too.
    openHistory: setHistoryTask,
  }), [slug, version, taskPrefix, sprintIdx, openPeek])
  const canMoveVersion = versions.some(v => v.version !== version) ? setMoveTask : null
  const [addingRoot, setAddingRoot] = useState(false)
  const [expandSignal, setExpandSignal] = useState(null)  // { n, value } broadcast to every TaskNode
  const [copiedAll, setCopiedAll] = useState(0)  // count of links in the last copy, 0 = idle
  const [ctxMenu, setCtxMenu] = useState(null)   // { x, y, task }
  function handleContextMenu(e, task) {
    // Activity/history is viewable by anyone with project access.
    e.preventDefault()
    setCtxMenu({ x: e.clientX, y: e.clientY, task })
  }
  function taskLabel(t) {
    return taskPrefix && t.seq != null ? `${taskPrefix}-${t.seq}` : (t.number ? `#${t.number}` : '')
  }
  const savedColumns = useColumns(slug)
  const savedCategories = useCategories(slug)
  const { epics } = useEpics(slug)
  const epicById = useMemo(() => epicMap(epics), [epics])
  const [showCatMgr, setShowCatMgr] = useState(false)
  const [assignees, setAssignees] = useState([])
  // Labels are mandatory on every create, so the list view needs them too — it was
  // the one surface that could still make an unlabelled task. Read-only here; the
  // board owns creating and editing them.
  const [labels, setLabels] = useState([])
  useEffect(() => {
    if (!slug) return
    let live = true
    apiFetch(withRev(`/api/projects/${slug}/labels`, 'labels', slug))
      .then(r => r.ok ? r.json() : [])
      .then(l => { if (live) setLabels(Array.isArray(l) ? l : []) })
      .catch(() => {})
    return () => { live = false }
  }, [slug])
  // Manual order is the default: it is the only sort where the rendered position matches
  // the `order` field that numbers (1.2.3, 1.2.4 …) are derived from, so a drag both
  // moves the row and renumbers it. Under newest/oldest the numbers look shuffled.
  const [sortBy, setSortBy] = useState('order')
  // One box for both — same as the board's. A query that names a real person is
  // treated as a person search; anything else is a plain text match.
  const [search, setSearch] = useState('')
  const [filterStatuses, setFilterStatuses] = useState([])
  const [filterPriorities, setFilterPriorities] = useState([])
  const [filterCategories, setFilterCategories] = useState([])
  const [startFrom, setStartFrom] = useState('')
  const [startTo, setStartTo] = useState('')
  const [dueFrom, setDueFrom] = useState('')
  const [dueTo, setDueTo] = useState('')
  const [dueDates, setDueDates] = useState([])   // specific YYYY-MM-DD picks
  const [showFilters, setShowFilters] = useState(false)   // right-hand drawer
  const draggedId = useRef(null)
  const [dropTarget, setDropTarget] = useState(null)
  const [undoStack, setUndoStack] = useState([])   // snapshots of task positions, newest last
  const canReorder = hasPerm(currentUser, 'task:update')
  // Dragging writes `order`, which newest/oldest ignore — so drag is live in manual order
  // only, otherwise a drop would silently change nothing on screen.
  const canDrag = canReorder && sortBy === 'order'

  // Snapshot every task's parentId/order so a move can be reverted exactly.
  function snapshotPositions() {
    return (tasks || []).map(t => ({ id: t.id, parentId: t.parentId || null, order: t.order }))
  }

  function handleUndo() {
    setUndoStack(prev => {
      if (prev.length === 0) return prev
      const positions = prev[prev.length - 1]
      // The snapshot already is the target layout for every task, so it replays
      // directly as an optimistic multi-row update.
      const patches = Object.fromEntries(positions.map(p => [p.id, { parentId: p.parentId, order: p.order }]))
      enqueue({
        url: `${apiBase}/${positions[0]?.id || 'undo'}`,
        method: 'PATCH',
        body: { action: 'restorePositions', positions },
        label: 'Undo move',
        optimistic: { entity: 'task', op: 'updateMany', scope: apiBase, patches },
      })
      return prev.slice(0, -1)
    })
  }

  const dnd = {
    dropTarget,
    onDragStart(nodeId) { draggedId.current = nodeId },
    onDragOver(nodeId, zone) {
      if (draggedId.current === nodeId) return
      setDropTarget(prev => prev?.id === nodeId && prev?.zone === zone ? prev : { id: nodeId, zone })
    },
    onDrop(nodeId) {
      const sourceId = draggedId.current
      const zone = dropTarget?.zone
      draggedId.current = null
      setDropTarget(null)
      if (!sourceId || sourceId === nodeId || !zone) return
      // Capture layout before mutating so Ctrl+Z / Undo can revert it.
      const snapshot = snapshotPositions()
      setUndoStack(prev => [...prev, snapshot].slice(-50))
      // The server recomputes parentId/order for the moved node and its new siblings;
      // reproducing that here would mean duplicating moveTask(). The drag is queued
      // instead, and the tree settles when the refetch lands.
      enqueue({
        url: `${apiBase}/${sourceId}`,
        method: 'PATCH',
        body: { action: 'move', targetId: nodeId, position: zone },
        label: 'Move task',
      })
    },
    onDragEnd() { draggedId.current = null; setDropTarget(null) },
  }

  // Ctrl+Z / Cmd+Z undoes the last drag-move (ignored while typing in a field).
  useEffect(() => {
    if (!canReorder) return
    function onKey(e) {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return
      const tag = (e.target.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return
      e.preventDefault()
      handleUndo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canReorder, apiBase, onRefresh])

  useEffect(() => {
    apiFetch(assigneesUrl()).then(r => r.ok ? r.json() : []).then(setAssignees).catch(() => {})
  }, [])

  const liveTasks = (tasks || []).filter(t => !t.archived)
  const tree = buildTree(liveTasks, sortBy)

  // Distinct due dates present across tasks (YYYY-MM-DD), ascending.
  const availableDueDates = dueDateOptions || [...new Set(
    liveTasks.map(t => (t.dueDate || '').slice(0, 10)).filter(Boolean)
  )].sort()

  // Filtering by category must use the *effective* value, so filtering on "Backend"
  // also surfaces the sub-tasks that inherit it rather than only the one row that
  // happens to store the id.
  const byId = taskIndex(liveTasks)
  const effCat = t => effectiveCategory(t, byId)

  const q = search.toLowerCase().trim()
  // If the query names a real user, surface ONLY the tasks that person is on
  // (assignee or @mention) — never rows that merely mention the name in their
  // title or description. Same rule the board uses.
  const isPersonQuery = !!q && assignees.some(p => (p.name || '').toLowerCase().includes(q))
  const isFiltering = q || filterStatuses.length > 0 || filterPriorities.length > 0 || filterCategories.length > 0 || startFrom || startTo || dueFrom || dueTo || dueDates.length > 0
  const filtered = isFiltering
    ? liveTasks.filter(t => {
        const taskAssignees = (Array.isArray(t.assignees) ? t.assignees : (t.assignee ? [t.assignee] : []))
          .map(a => (typeof a === 'object' ? a?.name : a) || '')
        const onPerson = !!q && (
          taskAssignees.some(a => a.toLowerCase().includes(q)) ||
          mentionedNames(t).some(m => m.toLowerCase().includes(q))
        )
        const matchesSearch = !q || (isPersonQuery ? onPerson : (
          t.title.toLowerCase().includes(q) ||
          (t.description || '').toLowerCase().includes(q) ||
          onPerson ||
          (t.id || '').toString().toLowerCase().includes(q) ||
          (t.seq != null && t.seq.toString() === q) ||
          (t.seq != null && taskLabel(t).toLowerCase().includes(q)) ||
          (t.number || '').toString().includes(q) ||
          (t.autoNumber || '').toString().includes(q) ||
          (t.numberOverride || '').toString().includes(q)
        ))
        const matchesStatus = filterStatuses.length === 0 || filterStatuses.includes(t.status || 'todo')
        const matchesPriority = filterPriorities.length === 0 || filterPriorities.includes(t.priority || 'medium')
        const matchesCategory = filterCategories.length === 0 || filterCategories.includes(effCat(t) || '')
        const sd = t.startDate || ''
        const matchesStart = (!startFrom || (sd && sd >= startFrom)) && (!startTo || (sd && sd <= startTo))
        const dd = t.dueDate || ''
        const matchesDue = (!dueFrom || (dd && dd >= dueFrom)) && (!dueTo || (dd && dd <= dueTo))
        const matchesDueSet = dueDates.length === 0 || dueDates.includes(dd.slice(0, 10))
        return matchesSearch && matchesStatus && matchesPriority && matchesCategory && matchesStart && matchesDue && matchesDueSet
      }).sort(TASK_COMPARATORS[sortBy] || TASK_COMPARATORS.order)
    : null
  // Matched tasks plus their ancestors, nested so parents give context to matched children.
  const filteredTree = filtered ? buildFilteredTree(liveTasks, filtered, sortBy) : null

  // The Tasks page pages by story on the server (lib/task-page.js): report the search,
  // filters and sort so the server picks the matching stories. The rule above keeps
  // narrowing inside what was loaded.
  const deferredQ = useDeferredValue(q)
  useEffect(() => {
    if (!onFiltersChange) return
    const t = setTimeout(() => onFiltersChange({
      q: deferredQ, qperson: isPersonQuery ? '1' : '', qdesc: '1', sort: sortBy,
      status: filterStatuses, priority: filterPriorities,
      category: filterCategories.map(c => c || '__none'),
      startFrom, startTo, dueFrom, dueTo, dueDates,
    }), deferredQ ? 300 : 0)
    return () => clearTimeout(t)
  }, [onFiltersChange, deferredQ, isPersonQuery, sortBy, filterStatuses, filterPriorities, filterCategories, startFrom, startTo, dueFrom, dueTo, dueDates])

  // Board columns first (including empty ones the user just added), then any status
  // a task carries that no column covers.
  const columns = columnsWithTaskStatuses(savedColumns, liveTasks)
  // A new story starts in the backlog — when the project still has that column.
  const newStoryForm = { ...blankForm(), status: columns.some(c => c.status === 'backlog') ? 'backlog' : 'todo' }
  // Same rescue for categories: a task keeping the id of a deleted category still
  // gets a chip and a filter entry instead of silently reading as uncategorised.
  const categories = categoriesWithTaskValues(savedCategories, liveTasks)
  const catById = categoryMap(categories)

  // Badge on the Filters button — one count per filter that is actually narrowing the list.
  // Search is not counted — it sits in the toolbar with its own clear button.
  const activeFilterCount =
    (filterStatuses.length ? 1 : 0) +
    (filterPriorities.length ? 1 : 0) +
    (filterCategories.length ? 1 : 0) +
    (startFrom || startTo ? 1 : 0) +
    (dueFrom || dueTo ? 1 : 0) +
    (dueDates.length ? 1 : 0)

  function clearFilters() {
    setSearch(''); setFilterStatuses([]); setFilterPriorities([]); setFilterCategories([])
    setStartFrom(''); setStartTo(''); setDueFrom(''); setDueTo(''); setDueDates([])
  }

  function toggleDueDate(d) {
    setDueDates(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d])
  }

  function toggleStatus(s) {
    setFilterStatuses(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s])
  }

  function togglePriority(p) {
    setFilterPriorities(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])
  }

  function toggleCategory(c) {
    setFilterCategories(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c])
  }

  // Copies one indented markdown link per task, in the order the tree renders them —
  // so a filtered/searched view exports exactly what is on screen.
  async function copyAllLinks() {
    const lines = []
    function walk(nodes, depth) {
      for (const n of nodes) {
        const id = taskLabel(n) || `#${n.number}`
        lines.push(`${'  '.repeat(depth)}- [${id} · ${n.title}](${taskShareLink(n.id)})`)
        walk(n.children || [], depth + 1)
      }
    }
    walk(filteredTree || tree, 0)
    if (!lines.length) return
    if (!(await copyText(lines.join('\n')))) return
    setCopiedAll(lines.length)
    setTimeout(() => setCopiedAll(0), 2000)
  }

  function broadcastExpand(value) {
    setExpandSignal(prev => ({ n: (prev?.n || 0) + 1, value }))
  }

  // Only tasks whose parent is still live actually nest — buildTree() re-roots the rest.
  const liveIds = new Set(liveTasks.map(t => t.id))
  const hasSubTasks = liveTasks.some(t => t.parentId && liveIds.has(t.parentId))

  // A story (root task) — needs task:create and the story right (lib/task-nesting.js).
  const canAddStory = hasPerm(currentUser, 'task:create') && canAddUnder(currentUser, null)

  function handleAddRoot(form) {
    const draft = taskDraft({ ...form, parentId: null, numberOverride: form.numberOverride || null })
    enqueue({
      url: apiBase,
      method: 'POST',
      body: taskCreateBody(draft),
      label: `Add task “${draft.title}”`,
      optimistic: { entity: 'task', op: 'create', scope: apiBase, data: draft },
    })
    setAddingRoot(false)
  }

  return (
    <TreeCtx.Provider value={treeCtx}>
    <MoveVersionCtx.Provider value={canMoveVersion}>
    <div className="task-tree">
      <div className="task-tree-toolbar">
        {/* A story. Admin and superadmin only: a regular user adds children only. */}
        {canAddStory && (
          <button type="button" className="btn-add-task tt-toolbar-btn" onClick={() => setAddingRoot(v => !v)} aria-expanded={addingRoot}>
            {addingRoot ? 'Cancel' : '+ Add Task'}
          </button>
        )}
        {canReorder && (
          <button
            type="button"
            className="btn-ghost tt-toolbar-btn tt-undo"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title={undoStack.length ? 'Undo last drag move (Ctrl+Z)' : 'Nothing to undo — drag a row to reorder or nest it'}
          >
            <span aria-hidden="true">↶</span> Undo{undoStack.length ? ` (${undoStack.length})` : ''}
          </button>
        )}
        {hasSubTasks && (
          <div className="tt-expand-group" role="group" aria-label="Sub-tasks">
            <button
              type="button"
              className="btn-ghost tt-toolbar-btn"
              onClick={() => broadcastExpand(true)}
              title="Expand all sub-tasks"
              aria-label="Expand all sub-tasks"
            >
              <span aria-hidden="true">⊞</span><span className="tt-expand-label"> Expand all</span>
            </button>
            <button
              type="button"
              className="btn-ghost tt-toolbar-btn"
              onClick={() => broadcastExpand(false)}
              title="Collapse all sub-tasks"
              aria-label="Collapse all sub-tasks"
            >
              <span aria-hidden="true">⊟</span><span className="tt-expand-label"> Collapse all</span>
            </button>
          </div>
        )}
        <div className="search-bar tt-search">
          <input
            className="form-input search-input"
            list="tt-assignee-list"
            placeholder="Search tasks or people…"
            aria-label="Search tasks or people"
            value={search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && search) { e.preventDefault(); setSearch('') } }}
          />
          {search && (
            <button type="button" className="btn-ghost search-clear" onClick={() => setSearch('')} title="Clear search" aria-label="Clear search">&#x2715;</button>
          )}
          <datalist id="tt-assignee-list">
            {assignees.map(a => <option key={a.name} value={a.name} />)}
          </datalist>
        </div>
        {/* Kept while a search/filter matches nothing, so the toolbar doesn't jump. */}
        {(liveTasks.length > 0 || isFiltering) && (
          <select
            className="form-input filter-select tt-sort"
            value={sortBy}
            onChange={e => setSortBy(e.target.value)}
            aria-label="Sort tasks"
            title={canReorder && sortBy !== 'order' ? 'Switch to Manual order to drag tasks' : 'Sort tasks'}
          >
            <option value="order">Manual order</option>
            <option value="newest">Latest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        )}
        <button
          type="button"
          className={`btn-ghost tt-toolbar-btn tt-filters-btn${activeFilterCount ? ' active' : ''}`}
          onClick={() => setShowFilters(true)}
          aria-haspopup="dialog"
          aria-expanded={showFilters}
          aria-label={activeFilterCount ? `Filters, ${activeFilterCount} active` : 'Filters'}
          title="Status, priority, category and date filters, plus link export"
        >
          <span aria-hidden="true">☰</span> Filters{activeFilterCount ? <span className="tt-filters-count" aria-hidden="true">{activeFilterCount}</span> : null}
        </button>
        {isFiltering && (
          <button type="button" className="btn-ghost tt-toolbar-btn" onClick={clearFilters} title="Clear search and all filters">Clear</button>
        )}
        {liveTasks.length > 0 && (
          <span className="task-count-label" aria-live="polite">
            {filtered ? `${filtered.length} of ${liveTasks.length}` : `${liveTasks.length} task${liveTasks.length !== 1 ? 's' : ''}`}
          </span>
        )}
      </div>

      <FilterSidebar
        open={showFilters}
        onClose={() => setShowFilters(false)}
        activeCount={activeFilterCount}
        onClear={clearFilters}
        footer={
          <>
            <span className="task-count-label">
              {filtered ? `${filtered.length} of ${liveTasks.length} shown` : `${liveTasks.length} task${liveTasks.length !== 1 ? 's' : ''}`}
            </span>
            <button type="button" className="btn-add-task tt-toolbar-btn" onClick={() => setShowFilters(false)}>Done</button>
          </>
        }
      >
        {liveTasks.length > 0 && (
          <SidebarSection label="Status" count={filterStatuses.length} onClear={() => setFilterStatuses([])}>
            <SidebarCheckList
              options={columns.map(c => ({ value: c.status, label: c.label }))}
              selected={filterStatuses}
              onToggle={toggleStatus}
            />
          </SidebarSection>
        )}

        {liveTasks.length > 0 && (
          <SidebarSection label="Priority" count={filterPriorities.length} onClear={() => setFilterPriorities([])}>
            <SidebarCheckList
              options={PRIORITY_ORDER.map(p => ({ value: p, label: p.charAt(0).toUpperCase() + p.slice(1) }))}
              selected={filterPriorities}
              onToggle={togglePriority}
            />
          </SidebarSection>
        )}

        {liveTasks.length > 0 && categories.length > 0 && (
          <SidebarSection label="Category" count={filterCategories.length} onClear={() => setFilterCategories([])}>
            <SidebarCheckList
              options={[...categories.map(c => ({ value: c.id, label: c.name })), { value: '', label: 'Uncategorised' }]}
              selected={filterCategories}
              onToggle={toggleCategory}
              scroll
            />
          </SidebarSection>
        )}

        {liveTasks.length > 0 && (
          <SidebarSection label="Start date" count={startFrom || startTo ? 1 : 0} onClear={() => { setStartFrom(''); setStartTo('') }}>
            <div className="filter-sidebar-range">
              <input type="date" className="form-input tt-date-input" value={startFrom} onChange={e => setStartFrom(e.target.value)} title="Start date from" aria-label="Start date from" />
              <span className="tt-date-filter-sep">–</span>
              <input type="date" className="form-input tt-date-input" value={startTo} min={startFrom || undefined} onChange={e => setStartTo(e.target.value)} title="Start date to" aria-label="Start date to" />
            </div>
          </SidebarSection>
        )}

        {liveTasks.length > 0 && (
          <SidebarSection label="Due date" count={dueFrom || dueTo ? 1 : 0} onClear={() => { setDueFrom(''); setDueTo('') }}>
            <div className="filter-sidebar-range">
              <input type="date" className="form-input tt-date-input" value={dueFrom} onChange={e => setDueFrom(e.target.value)} title="Due date from" aria-label="Due date from" />
              <span className="tt-date-filter-sep">–</span>
              <input type="date" className="form-input tt-date-input" value={dueTo} min={dueFrom || undefined} onChange={e => setDueTo(e.target.value)} title="Due date to" aria-label="Due date to" />
            </div>
          </SidebarSection>
        )}

        {liveTasks.length > 0 && availableDueDates.length > 0 && (
          <SidebarSection label="Specific due dates" count={dueDates.length} onClear={() => setDueDates([])}>
            <SidebarCheckList
              options={availableDueDates.map(d => ({ value: d, label: formatDate(d) }))}
              selected={dueDates}
              onToggle={toggleDueDate}
              scroll
            />
          </SidebarSection>
        )}

        <SidebarSection label="Tools">
          <div className="filter-sidebar-actions">
            {liveTasks.length > 0 && (
              <button
                type="button"
                className="btn-ghost tt-toolbar-btn"
                onClick={copyAllLinks}
                title="Copy a shareable link for every task shown"
              >
                {copiedAll ? `✓ Copied ${copiedAll}` : '🔗 Copy links'}
              </button>
            )}
            {slug && (
              <button
                type="button"
                className="btn-ghost tt-toolbar-btn"
                onClick={() => { setShowFilters(false); setShowCatMgr(true) }}
                title="Categories group work within a story (Frontend, Backend, UI/UX…)"
              >
                🗂 Categories{categories.length ? ` (${categories.length})` : ''}
              </button>
            )}
          </div>
        </SidebarSection>
      </FilterSidebar>

      {addingRoot && (
        <div className="task-inline-form tt-add-root">
          <TaskForm initial={newStoryForm} onSave={handleAddRoot} onCancel={() => setAddingRoot(false)} label="Add Story" assignees={assignees} showCreator currentUser={currentUser} columns={columns} categories={categories} labels={labels} epics={epics} showEpic />
        </div>
      )}

      {filtered ? (
        filtered.length === 0 ? (
          <div className="empty-state-sm tt-empty" role="status">
            <p className="tt-empty-title">{q && !activeFilterCount ? <>No tasks match “{search.trim()}”</> : 'No tasks match the current search and filters'}</p>
            {versions.length > 1 && <p className="tt-empty-hint">Only this version's list is searched — switch versions above to look elsewhere.</p>}
            <button type="button" className="btn-ghost tt-toolbar-btn" onClick={clearFilters}>Clear {activeFilterCount ? (q ? 'search and filters' : 'filters') : 'search'}</button>
          </div>
        ) : (
          <div className="task-list">
            <ListHead />
            {filteredTree.map(node => (
              <TaskNode key={node.id} node={node} apiBase={apiBase} onRefresh={onRefresh} depth={0} assignees={assignees} currentUser={currentUser} dnd={canDrag ? dnd : null} taskAcl={taskAcl} taskPrefix={taskPrefix} onContextMenu={handleContextMenu} columns={columns} categories={categories} catById={catById} labels={labels} focusId={focusTaskId} expandSignal={expandSignal} epics={epics} epicById={epicById} />
            ))}
          </div>
        )
      ) : tree.length === 0 && !addingRoot ? (
        <div className="empty-state-sm tt-empty" role="status">
          <p className="tt-empty-title">No tasks in this list yet</p>
          <p className="tt-empty-hint">
            {canAddStory ? 'Use “+ Add Task” above to add the first story — its sub-tasks go under it.' : 'Stories added by your leads will show up here.'}
          </p>
        </div>
      ) : (
        <div className="task-list">
          <ListHead />
          {tree.map(node => (
            <TaskNode key={node.id} node={node} apiBase={apiBase} onRefresh={onRefresh} depth={0} assignees={assignees} currentUser={currentUser} dnd={canDrag ? dnd : null} taskAcl={taskAcl} taskPrefix={taskPrefix} onContextMenu={handleContextMenu} columns={columns} categories={categories} catById={catById} labels={labels} focusId={focusTaskId} expandSignal={expandSignal} epics={epics} epicById={epicById} />
          ))}
        </div>
      )}

      {ctxMenu && (
        <TaskContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          items={[{ label: 'View activity / history', icon: '🕑', onClick: () => setHistoryTask(ctxMenu.task) }]}
        />
      )}
      {showCatMgr && (
        <CategoryManager
          slug={slug}
          categories={savedCategories}
          tasks={liveTasks}
          currentUser={currentUser}
          onClose={() => setShowCatMgr(false)}
        />
      )}
      {historyTask && (
        <TaskHistoryModal
          apiBase={apiBase}
          task={historyTask}
          label={taskLabel(historyTask)}
          onClose={() => setHistoryTask(null)}
        />
      )}
      {moveTask && (
        <MoveVersionModal
          slug={slug}
          task={moveTask}
          label={taskLabel(moveTask)}
          version={version}
          versions={versions}
          onClose={() => setMoveTask(null)}
          onMoved={() => onRefresh?.()}
        />
      )}
      {peek}
      {sprintTask && (
        <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) setSprintTask(null) }}>
          <div className="kanban-modal" role="dialog" aria-modal="true" aria-label="Sprint" onKeyDown={e => { if (e.key === 'Escape') setSprintTask(null) }}>
            <div className="kanban-modal-header">
              <span>Sprint</span>
              <button className="kanban-modal-close" onClick={() => setSprintTask(null)} aria-label="Close">✕</button>
            </div>
            <div className="task-form">
              <div className="move-version-story">{taskLabel(sprintTask) ? <strong>{taskLabel(sprintTask)}</strong> : null} {sprintTask.title}</div>
              <label className="task-form-date">
                <span className="task-form-date-label">Sprint</span>
                <SprintSelect slug={slug} storyId={sprintTask.id} index={sprintIdx} onDone={() => { setSprintTask(null); onRefresh?.() }} />
              </label>
              <div className="task-form-hint">Its sub-tasks come along. Picking another sprint moves it out of its current one.</div>
              <div className="sprint-modal-actions">
                <button className="btn-ghost" onClick={() => setSprintTask(null)}>Close</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
    </MoveVersionCtx.Provider>
    </TreeCtx.Provider>
  )
}
