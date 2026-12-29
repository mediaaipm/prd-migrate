import { useState, useEffect, useRef } from 'react'
import { apiFetch } from '../lib/api-fetch'
import { useTaskPeek } from './TaskPeekModal'
import { commentCount, mentionedNames } from '../lib/task-comments'
import { isLeadUser, statusBlockedFor, subtaskDoneOpen } from '../lib/roles'
import { needsPoints, POINTS_NEEDED } from '../lib/story-points'
import { needsHours, askHours, hoursBlockers, hoursMissingMessage, newHoursProblem, hasHours } from '../lib/subtask-hours'
import { reviewBlockers, subtasksOpenMessage } from '../lib/review-gate'
import { enqueue, onSync } from '../lib/submit-queue'
import { taskDraft, taskCreateBody } from '../lib/task-draft'
import AssigneeInput from './AssigneeInput'
import SubmitButton from './SubmitButton'
import TaskForm, { blankForm } from './TaskForm'
import TaskContextMenu from './TaskContextMenu'
import TaskHistoryModal from './TaskHistoryModal'
import FilterSidebar, { SidebarSection, SidebarCheckList } from './FilterSidebar'
import { DEFAULT_COLUMNS, COL_COLORS, useColumns, saveColumns, labelForStatus } from '../lib/kanban-columns'
import { useCategories, categoriesWithTaskValues, categoryMap, effectiveCategory, taskIndex, railRollups, RAIL_STATE_LABEL } from '../lib/categories'
import { useEpics } from '../lib/epics'
import CategoryManager from './CategoryManager'
import CellPeekModal from './CellPeekModal'
import { isSuperAdmin, canAddUnder, hasPerm } from '../lib/client-permissions'
import { withRev, bumpRev, assigneesUrl } from '../lib/config-cache'
import { statusOptimistic } from '../lib/task-cascade'
import SubtaskList from './SubtaskList'
import SubtaskBoard from './SubtaskBoard'
import { taskShareLink, copyText } from '../lib/task-link'
import { checklistProgress } from '../lib/task-checklist'
import { acceptanceProgress, unmetAcceptance } from '../lib/task-acceptance'
import PersonLink from './PersonLink'
import { reworkNote } from '../lib/qa-note'

const PRIORITY_ORDER = ['critical', 'high', 'medium', 'low']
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

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Picker options are plain YYYY-MM-DD strings — parse them literally so a UTC
// midnight date never renders as the previous day.
function formatIsoDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || '')
  if (!m) return v
  const [, y, mo, d] = m
  return `${MONTH_ABBR[+mo - 1]} ${+d}, ${y}`
}

// Enter / Space on a role="button" element. Only when the element itself has focus:
// a key pressed on a button *inside* a card (copy link, comments) must not also
// open the card behind it.
function activateKey(e, fn) {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
}

function updateAtPath(tree, path, updater) {
  if (path.length === 0) return updater(tree)
  const [head, ...rest] = path
  const newChildren = [...tree.children]
  newChildren[head] = updateAtPath(newChildren[head], rest, updater)
  return { ...tree, children: newChildren }
}

function slugify(label, existingStatuses) {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'col'
  const set = new Set(existingStatuses)
  if (!set.has(base)) return base
  let i = 2
  while (set.has(`${base}-${i}`)) i++
  return `${base}-${i}`
}

export default function KanbanBoard({ tasks, apiBase, slug, currentUser, taskAcl, onAclChange, taskPrefix, onPrefixChange, taskSeqStart, onSeqStartChange, focusTaskId, onColumnTasksMoved, onRefresh, onFiltersChange, dueDateOptions }) {
  // Full edit for admins and leads holding task:update (lib/roles.js); everyone else
  // may only change the status of their own tasks.
  const canEditAll = !!currentUser?.isAdmin || (isLeadUser(currentUser) && hasPerm(currentUser, 'task:update'))
  const isMine = task => !!currentUser?.name && (Array.isArray(task?.assignees) ? task.assignees : (task?.assignee ? [task.assignee] : []))
    .some(a => (typeof a === 'object' ? a?.name : a) === currentUser.name)
  const canChangeStatus = task => canEditAll || isMine(task)
  // A regular user adds children only, so every add on this board is gated by the
  // parent it would hang the new task off — see lib/task-nesting.js. Admins are
  // uncapped; a user with task:create gets `+ sub-task` on cards, never a new story.
  const canAddTaskUnder = parent => hasPerm(currentUser, 'task:create') && canAddUnder(currentUser, parent)
  const canAddRootTask = canAddTaskUnder(null)
  // Global superadmin blocklist: statuses a regular user may never set (any project).
  // Leads (admin, manager, team lead) are exempt. Mirrors isPrivileged() on the server.
  const isPriv = isLeadUser(currentUser)
  const blockedForMe = statusBlockedFor(currentUser)
  // Project ACL: which statuses a non-admin assignee may set (admins unrestricted).
  // `task` lets Done through on a sub-task (lib/roles.js subtaskDoneOpen).
  const statusAllowedForUser = (status, task) => {
    if (!isPriv && blockedForMe(status, task)) return false
    if (canEditAll) return true
    if (taskAcl?.assigneeCanChangeStatus === false) return false
    if (subtaskDoneOpen(status, task)) return true
    const list = taskAcl?.assigneeStatuses
    if (!Array.isArray(list)) return true
    return list.includes(status)
  }

  // The column layout is global per project and owned by super admins; everyone
  // else sees it read-only. `columns` mirrors the server copy so an edit paints
  // immediately, then reverts if the PUT is rejected.
  const canEditColumns = isSuperAdmin(currentUser)
  // Categories are the board's second axis (rails, once the swimlane view lands);
  // here they are read for the card chip, the edit form and the filter.
  const savedCategories = useCategories(slug)
  const { epics } = useEpics(slug)
  const [showCatMgr, setShowCatMgr] = useState(false)
  // Rescue any category id a task still carries after its definition was deleted,
  // exactly as the column reconciliation below does for a stray status.
  const categories = categoriesWithTaskValues(savedCategories, tasks)
  const catById = categoryMap(categories)
  // Resolved against the *whole* task list, not the filtered one, so a sub-task
  // still inherits from an ancestor the current filter hides.
  const catTaskIndex = taskIndex(tasks)
  const catOf = task => effectiveCategory(task, catTaskIndex)
  const serverColumns = useColumns(slug)
  const [columns, setColumns] = useState(serverColumns)
  const [colError, setColError] = useState('')

  useEffect(() => { setColumns(serverColumns) }, [serverColumns])

  function commitColumns(next, moveTo) {
    setColumns(next)
    setColError('')
    // Saving broadcasts, so the task list and calendar pick the change up live.
    return saveColumns(slug, next, moveTo).catch(err => {
      setColError(err.message || 'Could not save columns')
      setColumns(serverColumns)
      if (moveTo) throw err   // the delete dialog shows it; other callers just see colError
    })
  }

  // Reconcile columns with statuses present in tasks. A task set (e.g. from the
  // calendar) to a status with no column would otherwise vanish from the board.
  // Local only — a stray status must not rewrite the shared layout, and only a
  // super admin could persist it anyway.
  useEffect(() => {
    // Resolve against `prev`, not the render's `columns`: this effect and the
    // sync above can fire in the same commit, and a status the incoming server
    // copy already defines must not be appended a second time.
    setColumns(prev => {
      const known = new Set(prev.map(c => c.status))
      const fallback = DEFAULT_COLUMNS.reduce((m, c) => (m[c.status] = c, m), {})
      const missing = []
      for (const t of tasks) {
        if (t.archived || !t.status || known.has(t.status)) continue
        known.add(t.status)
        missing.push(fallback[t.status] || {
          status: t.status,
          label: labelForStatus(t.status),
          color: COL_COLORS[(prev.length + missing.length) % COL_COLORS.length],
        })
      }
      return missing.length ? [...prev, ...missing] : prev
    })
  }, [tasks, serverColumns]) // eslint-disable-line react-hooks/exhaustive-deps

  const [draggingId, setDraggingId] = useState(null)
  const [dragOverStatus, setDragOverStatus] = useState(null)
  const [dragOverCard, setDragOverCard] = useState(null) // { id, pos: 'before' | 'after' }
  const [swimOver, setSwimOver] = useState(null)         // "rootId|railId|status" of the hovered cell
  // The overflow popup. Holds the *coordinates* of a cell, never a task list, so
  // moving a task out of the cell from inside the popup drops it from the popup
  // too instead of leaving a stale row behind.
  const [cellPeek, setCellPeek] = useState(null)         // { rootId, railId, status, laneTitle, railName }
  const [addingFor, setAddingFor] = useState(null)
  const [addForm, setAddForm] = useState(null)
  const [quickAddFor, setQuickAddFor] = useState(null)
  const [quickAddTitle, setQuickAddTitle] = useState('')
  const [quickAddLabels, setQuickAddLabels] = useState([])
  const [subAddFor, setSubAddFor] = useState(null) // parent task id, or LOOSE_LANE for a story-less add
  const [subAddCell, setSubAddCell] = useState(false)  // opened from a swimlane cell or the toolbar, not from a card
  // Seed values only — TaskForm owns the live fields once the dialog is open.
  const [subAddForm, setSubAddForm] = useState(blankForm())
  const [peek, openPeek] = useTaskPeek(onRefresh)
  // The one story whose sub-tasks are expanded — opening another collapses it.
  const [openSubsFor, setOpenSubsFor] = useState(null)
  const [assignees, setAssignees] = useState([])
  const [labels, setLabels] = useState([])
  const [animatingOut, setAnimatingOut] = useState(new Set())
  const [kbSearch, setKbSearch] = useState('')
  const [kbPriorities, setKbPriorities] = useState([])   // multi-select
  const [kbStatuses, setKbStatuses] = useState([])       // multi-select
  const [kbDate, setKbDate] = useState('')
  const [kbStartFrom, setKbStartFrom] = useState('')
  const [kbStartTo, setKbStartTo] = useState('')
  const [kbDueFrom, setKbDueFrom] = useState('')
  const [kbDueTo, setKbDueTo] = useState('')
  const [kbDueDates, setKbDueDates] = useState([])       // specific YYYY-MM-DD picks
  const [kbPerson, setKbPerson] = useState('')
  const [kbLabels, setKbLabels] = useState([])           // multi-select
  const [kbCategories, setKbCategories] = useState([])    // multi-select
  const [showKbFilters, setShowKbFilters] = useState(false)   // right-hand drawer

  function toggleKbCategory(c) {
    setKbCategories(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c])
  }

  // Board layout: plain columns, or swimlanes (story lane › category rail › status
  // column). A per-project preference, not a shared setting — unlike the column
  // layout itself, how you like to read the board is nobody else's business.
  const layoutKey = slug ? `kanban-layout:${slug}` : null
  const lanesKey = slug ? `kanban-lanes-collapsed:${slug}` : null
  // Two different axes, two different keys. `lanesKey` is which lane bodies are
  // hidden; `expandKey` is which lanes show every card instead of one card plus
  // a "+N more" chip.
  const expandKey = slug ? `kanban-lanes-expanded:${slug}` : null
  const subLaneKey = slug ? `kanban-sublane:${slug}` : null
  const [layout, setLayout] = useState('columns')
  // What the cards are: 'stories' (sub-tasks folded under them) or 'subtasks'.
  const cardsKey = slug ? `kanban-cards:${slug}` : null
  const [cards, setCards] = useState('stories')
  const subtaskView = cards === 'subtasks'
  // Sub-lane axis inside an open lane: category rails, or none — one row of
  // status cells per lane, which is the plain "story › status" board.
  const [subLane, setSubLane] = useState('category')
  const [collapsedLanes, setCollapsedLanes] = useState(() => new Set())
  // Lanes showing every card in every cell. Absent from this set is the default:
  // one card per cell with the rest behind "+N more".
  const [expandedLanes, setExpandedLanes] = useState(() => new Set())

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const l = layoutKey && localStorage.getItem(layoutKey)
      setLayout(l === 'swimlanes' ? 'swimlanes' : 'columns')
      setCards(cardsKey && localStorage.getItem(cardsKey) === 'subtasks' ? 'subtasks' : 'stories')
      const s = subLaneKey && localStorage.getItem(subLaneKey)
      setSubLane(s === 'none' ? 'none' : 'category')
      const c = lanesKey && localStorage.getItem(lanesKey)
      const parsed = c && JSON.parse(c)
      setCollapsedLanes(new Set(Array.isArray(parsed) ? parsed : []))
      const x = expandKey && localStorage.getItem(expandKey)
      const parsedX = x && JSON.parse(x)
      setExpandedLanes(new Set(Array.isArray(parsedX) ? parsedX : []))
    } catch { /* first run, or storage disabled */ }
  }, [layoutKey, cardsKey, lanesKey, expandKey, subLaneKey])

  function chooseCards(next) {
    setCards(next)
    // A story form left open would be orphaned: this view adds no stories.
    setSubAddFor(null); setAddingFor(null); setQuickAddFor(null)
    try { if (cardsKey) localStorage.setItem(cardsKey, next) } catch {}
  }

  function chooseLayout(next) {
    setLayout(next)
    try { if (layoutKey) localStorage.setItem(layoutKey, next) } catch {}
  }

  function chooseSubLane(next) {
    setSubLane(next)
    try { if (subLaneKey) localStorage.setItem(subLaneKey, next) } catch {}
  }

  function persistLanes(set) {
    try { if (lanesKey) localStorage.setItem(lanesKey, JSON.stringify([...set])) } catch {}
  }

  function toggleLane(id) {
    setCollapsedLanes(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      persistLanes(next)
      return next
    })
  }

  function persistExpanded(set) {
    try { if (expandKey) localStorage.setItem(expandKey, JSON.stringify([...set])) } catch {}
  }

  // Expanding a lane implies opening it: "show every card" says nothing while the
  // lane body is hidden behind the caret. Collapsing only re-caps the cells — the
  // body stays open, because the "+N more" chips are the point of the collapsed
  // state and a hidden body has none.
  function toggleLaneExpanded(id) {
    const expand = !expandedLanes.has(id)
    setExpandedLanes(prev => {
      const next = new Set(prev)
      if (expand) next.add(id); else next.delete(id)
      persistExpanded(next)
      return next
    })
    if (expand && collapsedLanes.has(id)) {
      setCollapsedLanes(prev => {
        const next = new Set(prev)
        next.delete(id)
        persistLanes(next)
        return next
      })
    }
  }

  // The caret axis, in bulk: hide every lane's tasks down to its bar, or show
  // them all again. Writes the same set the carets write, so a lane's own caret
  // reflects it immediately.
  function setAllLanesCollapsed(collapse, ids) {
    const next = new Set(collapse ? ids : [])
    setCollapsedLanes(next)
    persistLanes(next)
  }

  // The global control drives the same per-lane state the carets write, so the
  // two never disagree: after "Expand all" every lane's own chip reads Collapse.
  function setAllLanesExpanded(expand, ids) {
    const next = new Set(expand ? ids : [])
    setExpandedLanes(next)
    persistExpanded(next)
    // Either direction opens every body — expanded lanes have to show their
    // cards, and a collapsed-all board still has to show its "+N more" chips.
    const open = new Set()
    setCollapsedLanes(open)
    persistLanes(open)
  }

  function toggleKbStatus(s) {
    setKbStatuses(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s])
  }
  function toggleKbPriority(p) {
    setKbPriorities(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])
  }
  function toggleKbDueDate(d) {
    setKbDueDates(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d])
  }
  function toggleKbLabel(id) {
    setKbLabels(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }
  function clearKbFilters() {
    setKbSearch(''); setKbPriorities([]); setKbStatuses([]); setKbDate('')
    setKbStartFrom(''); setKbStartTo(''); setKbDueFrom(''); setKbDueTo(''); setKbDueDates([])
    setKbPerson(''); setKbLabels([]); setKbCategories([])
  }


  // Right-click activity/history (viewable by anyone with project access)
  const [ctxMenu, setCtxMenu] = useState(null)   // { x, y, task }
  const [historyTask, setHistoryTask] = useState(null)
  function handleCardContextMenu(e, task) {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: e.clientX, y: e.clientY, task })
  }
  function taskLabel(t) {
    return taskPrefix && t.seq != null ? `${taskPrefix}-${t.seq}` : (t.number ? `#${t.number}` : '')
  }

  // Share links
  const [copiedId, setCopiedId] = useState(null)  // card whose link was just copied
  const [copiedAll, setCopiedAll] = useState(0)   // links in the last bulk copy, 0 = idle
  const focusCardRef = useRef(null)

  useEffect(() => {
    if (!focusTaskId || !focusCardRef.current) return
    focusCardRef.current.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' })
  }, [focusTaskId, tasks.length])

  async function copyCardLink(e, task) {
    e.stopPropagation()
    if (!(await copyText(taskShareLink(task.id)))) return
    setCopiedId(task.id)
    setTimeout(() => setCopiedId(null), 1500)
  }

  // One indented markdown link per visible card, walking each column top-down so the
  // export mirrors the board — and so an active filter exports only what is on screen.
  async function copyAllLinks() {
    const lines = []
    function walk(task, col, depth) {
      const id = taskLabel(task) || `#${task.number}`
      lines.push(`${'  '.repeat(depth)}- [${id} · ${task.title}](${taskShareLink(task.id)})`)
      if (depth === 0) for (const { task: sub, depth: d } of storySubtasks(task.id)) {
        const subId = taskLabel(sub) || `#${sub.number}`
        lines.push(`${'  '.repeat(d + 1)}- [${subId} · ${sub.title}](${taskShareLink(sub.id)})`)
      }
    }
    for (const col of columns) {
      const cards = getColTasks(col.status)
      if (!cards.length) continue
      lines.push(`\n### ${col.label}`)
      for (const card of cards) walk(card, col, 0)
    }
    if (!lines.length) return
    if (!(await copyText(lines.join('\n').trim()))) return
    setCopiedAll(lines.filter(l => l.trimStart().startsWith('- ')).length)
    setTimeout(() => setCopiedAll(0), 2000)
  }

  // Label manager

  // Permissions (ACL) manager — admin sets which statuses assignees may set
  const [showAclMgr, setShowAclMgr] = useState(false)
  const [aclDraft, setAclDraft] = useState(null)

  // Column management
  const [addingCol, setAddingCol] = useState(false)
  const [newColForm, setNewColForm] = useState({ label: '', color: COL_COLORS[0] })
  const [editingColStatus, setEditingColStatus] = useState(null)
  const [editingColLabel, setEditingColLabel] = useState('')
  const [draggingColStatus, setDraggingColStatus] = useState(null)
  const [dragOverColStatus, setDragOverColStatus] = useState(null)

  const dragTypeRef = useRef(null)
  const boardWrapperRef = useRef(null)
  const panState = useRef({ isPanning: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 })

  const labelsApi = slug ? `/api/projects/${slug}/labels` : null
  const labelById = Object.fromEntries(labels.map(l => [l.id, l]))
  // Team (`labelIds`) is optional on every task (lib/task-teams.js).

  // Archived cards never show on the board.
  const boardTasks = tasks.filter(t => !t.archived)
  const taskById = Object.fromEntries(boardTasks.map(t => [t.id, t]))

  const STATUS_CYCLE = Object.fromEntries(
    columns.map((col, i) => [col.status, columns[(i + 1) % columns.length].status])
  )

  function matchesFilters(t) {
    const sq = kbSearch.toLowerCase().trim()
    const searchAssignees = Array.isArray(t.assignees)
      ? t.assignees.some(a => ((typeof a === 'object' ? a?.name : a) || '').toLowerCase().includes(sq))
      : false
    // @mentions of a person in this card's comments/updates also count as a match.
    const searchMentions = mentionedNames(t).some(m => m.toLowerCase().includes(sq))
    // If the query matches a real user's name, treat it as a person search: surface
    // ONLY tasks that person is on (assignee or @mention), never tasks that merely
    // contain the name in their title/description.
    const isPersonQuery = !!sq && assignees.some(p => (p.name || '').toLowerCase().includes(sq))
    if (sq) {
      if (isPersonQuery) {
        if (!(searchAssignees || searchMentions)) return false
      } else if (!(
        t.title.toLowerCase().includes(sq) ||
        (t.id || '').toString().toLowerCase().includes(sq) ||
        (t.seq != null && t.seq.toString() === sq) ||
        (t.seq != null && taskLabel(t).toLowerCase().includes(sq)) ||
        (t.number || '').toString().includes(sq) ||
        (t.autoNumber || '').toString().includes(sq) ||
        (t.numberOverride || '').toString().includes(sq) ||
        searchAssignees ||
        searchMentions
      )) return false
    }
    if (kbPriorities.length && !kbPriorities.includes(t.priority || 'medium')) return false
    if (kbStatuses.length && !kbStatuses.includes(t.status || 'todo')) return false
    if (kbLabels.length && !(Array.isArray(t.labelIds) && t.labelIds.some(id => kbLabels.includes(id)))) return false
    if (kbCategories.length && !kbCategories.includes(catOf(t) || '')) return false
    const sd = (t.startDate || '').slice(0, 10)
    if (kbStartFrom && !(sd && sd >= kbStartFrom)) return false
    if (kbStartTo && !(sd && sd <= kbStartTo)) return false
    const dd = (t.dueDate || '').slice(0, 10)
    if (kbDueFrom && !(dd && dd >= kbDueFrom)) return false
    if (kbDueTo && !(dd && dd <= kbDueTo)) return false
    if (kbDueDates.length && !kbDueDates.includes(dd)) return false
    if (kbPerson) {
      const pq = kbPerson.toLowerCase().trim()
      const ta = Array.isArray(t.assignees) ? t.assignees : []
      if (!ta.some(a => a.toLowerCase().includes(pq))) return false
    }
    if (kbDate) {
      const now = new Date()
      const due = t.dueDate ? new Date(t.dueDate) : null
      if (kbDate === 'overdue' && (!due || due >= now)) return false
      if (kbDate === 'this-week') {
        const weekEnd = new Date(now); weekEnd.setDate(now.getDate() + 7)
        if (!due || due < now || due > weekEnd) return false
      }
      if (kbDate === 'this-month') {
        const monthEnd = new Date(now); monthEnd.setDate(now.getDate() + 30)
        if (!due || due < now || due > monthEnd) return false
      }
      if (kbDate === 'no-date' && due) return false
    }
    return true
  }

  // Distinct due dates present on the board (YYYY-MM-DD), ascending — the "Pick dates" options.
  const availableDueDates = dueDateOptions || [...new Set(
    boardTasks.map(t => (t.dueDate || '').slice(0, 10)).filter(Boolean)
  )].sort()

  // Server paging (lib/task-page.js): the page asks the server for stories matching
  // these; matchesFilters() keeps narrowing inside what was loaded.
  const kbSearchQ = kbSearch.toLowerCase().trim()
  const kbPersonQuery = !!kbSearchQ && assignees.some(p => (p.name || '').toLowerCase().includes(kbSearchQ))
  useEffect(() => {
    if (!onFiltersChange) return
    const t = setTimeout(() => onFiltersChange({
      q: kbSearchQ, qperson: kbPersonQuery ? '1' : '', sort: 'board',
      status: kbStatuses, priority: kbPriorities, team: kbLabels,
      category: kbCategories.map(c => c || '__none'), person: kbPerson.trim(),
      startFrom: kbStartFrom, startTo: kbStartTo, dueFrom: kbDueFrom, dueTo: kbDueTo,
      dueDates: kbDueDates, dueWindow: kbDate,
    }), kbSearchQ || kbPerson ? 300 : 0)
    return () => clearTimeout(t)
  }, [onFiltersChange, kbSearchQ, kbPersonQuery, kbStatuses, kbPriorities, kbLabels, kbCategories, kbPerson, kbStartFrom, kbStartTo, kbDueFrom, kbDueTo, kbDueDates, kbDate])

  const hasKbFilters = !!(kbSearch || kbPriorities.length || kbStatuses.length || kbDate ||
    kbStartFrom || kbStartTo || kbDueFrom || kbDueTo || kbDueDates.length || kbPerson || kbLabels.length ||
    kbCategories.length)
  // Badge on the Filters button — one count per filter that is actually narrowing the board.
  const kbFilterCount =
    (kbStatuses.length ? 1 : 0) +
    (kbPriorities.length ? 1 : 0) +
    (kbCategories.length ? 1 : 0) +
    (kbLabels.length ? 1 : 0) +
    (kbStartFrom || kbStartTo ? 1 : 0) +
    (kbDueFrom || kbDueTo ? 1 : 0) +
    (kbDueDates.length ? 1 : 0) +
    (kbDate ? 1 : 0) +
    (kbPerson ? 1 : 0)
  // Strict match on what is listed: a story that matches shows with all its sub-tasks;
  // a story that only has matching sub-tasks shows dimmed, as their context, listing
  // just those. Sub-tasks are never cards of their own (lib/subtask-status.js), so
  // their story is the only place a matched one can appear.
  const matchIds = new Set(boardTasks.filter(matchesFilters).map(t => t.id))
  function isVisible(t) {
    if (!hasKbFilters) return true
    return matchIds.has(t.id)
  }
  const visibleTasks = boardTasks.filter(isVisible)
  const visibleIds = new Set(visibleTasks.map(t => t.id))
  // Stories drawn only because a sub-task under them matches the filters.
  const contextRootIds = new Set(visibleTasks.filter(t => t.parentId).map(t => topAncestorId(t.id)).filter(id => !visibleIds.has(id)))

  // Grab-to-pan, on both boards. Anything that is itself draggable or clickable is
  // excluded — the preventDefault below would otherwise swallow the card's own
  // dragstart, and a lane title that pans instead of opening is a broken link.
  function onBoardMouseDown(e) {
    if (e.target.closest('.kanban-card') || e.target.closest('.kanban-subtask-row') ||
        e.target.closest('button') || e.target.closest('input') || e.target.closest('select') ||
        e.target.closest('.kanban-column-header') ||
        e.target.closest('.swim-lane-title') || e.target.closest('.swim-head')) return
    const wrapper = boardWrapperRef.current
    if (!wrapper) return
    panState.current = {
      isPanning: true,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: wrapper.scrollLeft,
      scrollTop: wrapper.scrollTop,
    }
    wrapper.style.cursor = 'grabbing'
    e.preventDefault()
  }

  function onBoardMouseMove(e) {
    const ps = panState.current
    if (!ps.isPanning) return
    const wrapper = boardWrapperRef.current
    if (!wrapper) return
    wrapper.scrollLeft = ps.scrollLeft - (e.clientX - ps.startX)
    wrapper.scrollTop  = ps.scrollTop  - (e.clientY - ps.startY)
  }

  function onBoardMouseUp() {
    panState.current.isPanning = false
    if (boardWrapperRef.current) boardWrapperRef.current.style.cursor = 'grab'
  }

  async function cycleStatus(task, e) {
    e.stopPropagation()
    await updateStatus(task.id, STATUS_CYCLE[task.status] || columns[0]?.status || 'todo')
  }

  useEffect(() => {
    apiFetch(assigneesUrl())
      .then(r => r.ok ? r.json() : [])
      .then(setAssignees)
      .catch(() => {})
  }, [])

  function loadLabels() {
    if (!labelsApi) return
    apiFetch(withRev(labelsApi, 'labels', slug))
      .then(r => r.ok ? r.json() : []).then(setLabels).catch(() => {})
  }
  useEffect(() => { loadLabels() }, [labelsApi]) // eslint-disable-line react-hooks/exhaustive-deps

  // Labels are few and rarely edited, so rather than maintain an optimistic overlay
  // for them, just refetch when a queued label write reaches the server.
  useEffect(() => onSync(item => {
    // The write landed, so this tab's cached GET is now the stale one. New token first,
    // otherwise the refetch is answered from the browser cache with the pre-write list.
    if (labelsApi && item.url.startsWith(labelsApi)) { bumpRev('labels', slug); loadLabels() }
  }), [labelsApi]) // eslint-disable-line react-hooks/exhaustive-deps

  // --- Permissions (ACL) management ---
  function openAclMgr() {
    // null assigneeStatuses means "all allowed" — seed the draft with every column checked.
    const list = Array.isArray(taskAcl?.assigneeStatuses) ? taskAcl.assigneeStatuses : columns.map(c => c.status)
    setAclDraft({
      assigneeCanChangeStatus: taskAcl?.assigneeCanChangeStatus !== false,
      assigneeStatuses: list,
      taskPrefix: taskPrefix || '',
      taskSeqStart: String(taskSeqStart || 1),
    })
    setShowAclMgr(true)
  }
  function toggleAclStatus(status) {
    setAclDraft(d => ({
      ...d,
      assigneeStatuses: d.assigneeStatuses.includes(status)
        ? d.assigneeStatuses.filter(s => s !== status)
        : [...d.assigneeStatuses, status],
    }))
  }
  function saveAcl() {
    if (!slug || !aclDraft) return
    const payload = {
      assigneeCanChangeStatus: aclDraft.assigneeCanChangeStatus,
      assigneeStatuses: aclDraft.assigneeStatuses,
    }
    const prefix = (aclDraft.taskPrefix || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    const start = Math.max(1, parseInt(aclDraft.taskSeqStart, 10) || 1)
    enqueue({
      url: `/api/projects/${slug}`,
      method: 'PUT',
      body: { taskAcl: payload, taskPrefix: prefix, taskSeqStart: start },
      label: 'Save task settings',
    })
    onAclChange?.(payload)
    onPrefixChange?.(prefix)
    onSeqStartChange?.(start)
    setShowAclMgr(false)
  }

  // The column composer is the list's Add Task with the column pre-picked: same
  // TaskForm, same fields. Only `children` (the nested sub-task rows, which the
  // list has no equivalent of) lives outside the form.
  function startAdding(status) {
    setAddingFor(status)
    setAddForm({ initial: { ...blankForm(), status }, children: [] })
  }

  // Queue a task create and return the draft, so callers can reference the new id
  // immediately — before the POST has been sent, let alone answered.
  function enqueueCreate(fields, label) {
    const draft = taskDraft(fields)
    enqueue({
      url: apiBase,
      method: 'POST',
      body: taskCreateBody(draft),
      label: label || `Add card “${draft.title}”`,
      optimistic: { entity: 'task', op: 'create', scope: apiBase, data: draft },
    })
    return draft
  }

  function saveNew(form, opts = {}) {
    if (!form?.title.trim()) return
    const status = form.status
    // Hours typed on a nested row must be valid — checked before anything is queued.
    const rowProblem = rows => {
      for (const c of rows || []) {
        if (!c.title.trim()) continue
        const problem = newHoursProblem('todo', c.hours)
        if (problem) return `“${c.title.trim()}”: ${problem}`
        const nested = rowProblem(c.children)
        if (nested) return nested
      }
      return ''
    }
    const problem = rowProblem(addForm?.children)
    if (problem) { alert(problem); return }

    const root = enqueueCreate({
      ...form,
      category: form.category || null,
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      numberOverride: form.numberOverride || null,
      parentId: null,
    })

    // Children used to wait on their parent's POST to learn its id. Now the id is
    // generated up front, so the whole subtree is queued in one synchronous pass and
    // the FIFO drain guarantees a parent is committed before its children reference it.
    // Sub-tasks inherit the root's labels: labels are mandatory, and asking for them
    // again on every nested row of a composer would make the composer unusable.
    function queueChildren(children, parentId) {
      for (const child of (children || [])) {
        if (!child.title.trim()) continue
        const draft = enqueueCreate({
          title: child.title,
          priority: child.priority,
          hours: child.hours,
          // Without hours it can't start (lib/subtask-hours.js).
          status: hasHours(child) ? status : 'todo',
          labelIds: form.labelIds || [],
          parentId,
        })
        queueChildren(child.children, draft.id)
      }
    }
    queueChildren(addForm?.children, root.id)

    // "Add another" keeps the composer up; the nested rows belonged to the card
    // just queued, so they go with it.
    if (opts.keepOpen) { setAddForm(p => ({ ...p, children: [] })); return }
    setAddingFor(null)
    setAddForm(null)
  }

  // Quick-add (Trello-style inline card composer). Labels are mandatory, so this is
  // no longer strictly title-then-Enter — but the chips stay picked between cards,
  // so adding ten "backend" cards in a row is still one pick and ten titles.
  function quickAdd(status) {
    if (!quickAddTitle.trim()) return
    enqueueCreate({ title: quickAddTitle, status, priority: 'medium', labelIds: quickAddLabels })
    setQuickAddTitle('')
  }

  function toggleQuickLabel(id) {
    setQuickAddLabels(ids => ids.includes(id) ? ids.filter(l => l !== id) : [...ids, id])
  }

  // Says why the Add button is dead, next to the thing that would revive it. A
  // disabled button with no explanation is the worst version of this rule.


  // A sub-task starts life Not started, looking like its parent — same priority, owners,
  // deadline and labels — so the common case is title-then-Enter.
  function openSubAdd(parent) {
    setSubAddFor(parent.id)
    setSubAddCell(false)
    setSubAddForm({
      ...blankForm(),
      status: 'todo',
      priority: parent.priority || 'medium',
      assignees: Array.isArray(parent.assignees) ? [...parent.assignees] : [],
      dueDate: parent.dueDate || '',
      labelIds: Array.isArray(parent.labelIds) ? [...parent.labelIds] : [],
    })
  }

  // Adding from a swimlane cell. The cell's own coordinates are the answer to
  // three of the form's questions — which story, which category rail, which
  // column — so it opens with those filled in and only the title left to type.
  function openCellAdd(rootId, railId, status) {
    const parent = rootId === LOOSE_LANE ? null : taskById[rootId]
    setSubAddFor(rootId)
    setSubAddCell(true)
    setSubAddForm({
      ...blankForm(),
      status,
      // railId null means the rails are switched off — the cell says nothing
      // about category, so neither does the draft.
      category: railId || '',
      priority: parent?.priority || 'medium',
      assignees: Array.isArray(parent?.assignees) ? [...parent.assignees] : [],
      dueDate: parent?.dueDate || '',
      labelIds: Array.isArray(parent?.labelIds) ? [...parent.labelIds] : [],
    })
  }

  // Board-level Add Task, the twin of the list's toolbar button: no cell, no
  // parent, nothing pre-answered but the first column.
  function openBoardAdd() {
    setSubAddFor(LOOSE_LANE)
    setSubAddCell(true)
    setSubAddForm({ ...blankForm(), status: columns[0]?.status || 'todo' })
  }

  function closeSubAdd() {
    setSubAddFor(null)
    setSubAddCell(false)
    setSubAddForm(blankForm())
  }

  // Add a task, optionally under an existing card. TaskForm owns the fields and
  // the "add another" reset, so this only has to queue what it hands back.
  function addSubtask(parent, form, opts = {}) {
    if (!form?.title.trim()) return
    enqueueCreate({
      ...form,
      category: form.category || null,
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      numberOverride: form.numberOverride || null,
      parentId: parent ? parent.id : null,
    }, `Add ${parent ? 'sub-task' : 'task'} “${form.title.trim()}”`)
    if (!opts.keepOpen) closeSubAdd()
  }

  function renderSubFormChildren(children, path) {
    return children.map((child, idx) => (
      <div key={child._lid} className="kanban-add-subtask-block" style={{ paddingLeft: (path.length + 1) * 14 }}>
        <div className="kanban-add-subtask-row">
          <span className="kanban-subtask-indent-arrow">↳</span>
          <input
            className="form-input kanban-add-subtask-input"
            placeholder="Subtask title"
            value={child.title}
            autoFocus
            onChange={e => setAddForm(f => updateAtPath(f, [...path, idx], n => ({ ...n, title: e.target.value })))}
            onKeyDown={e => { if (e.key === 'Escape') setAddingFor(null) }}
          />
          <input
            className="form-input kanban-add-subtask-hours"
            type="number" inputMode="decimal" min="0" step="any"
            placeholder="Hrs"
            aria-label="Hours"
            title="Hours — needed before it can start"
            value={child.hours}
            onChange={e => setAddForm(f => updateAtPath(f, [...path, idx], n => ({ ...n, hours: e.target.value })))}
          />
          <select
            className="form-input kanban-add-subtask-priority"
            value={child.priority}
            onChange={e => setAddForm(f => updateAtPath(f, [...path, idx], n => ({ ...n, priority: e.target.value })))}
          >
            <option value="low">Low</option>
            <option value="medium">Med</option>
            <option value="high">High</option>
            <option value="critical">Crit</option>
          </select>
          <button
            className="btn-ghost kanban-add-subtask-remove"
            onClick={() => setAddForm(f => updateAtPath(f, path, n => ({ ...n, children: n.children.filter((_, i) => i !== idx) })))}
            title="Remove"
          >✕</button>
        </div>
        {renderSubFormChildren(child.children, [...path, idx])}
        <button
          className="kanban-add-subtask-btn kanban-add-subtask-btn--nested"
          onClick={() => setAddForm(f => updateAtPath(f, [...path, idx], n => ({ ...n, children: [...(n.children || []), { _lid: Date.now() + Math.random(), title: '', hours: '', priority: 'medium', children: [] }] })))}
        >+ Add sub-task</button>
      </div>
    ))
  }

  // A card click opens the shared task card (TaskPeekModal) — the same one the list
  // view, sprint board, calendar and QA board open. Edits there save through the task
  // PUT and the page reloads the loaded stories.
  const boardVersion = (apiBase.match(/\/versions\/([^/]+)\/tasks/) || [])[1] || null
  function openEdit(task) {
    openPeek({ slug, version: boardVersion ? decodeURIComponent(boardVersion) : null, id: task.id, prefix: taskPrefix })
  }

  // Queue a partial update to a task on this board.
  function enqueueUpdate(taskId, patch, label) {
    const prev = tasks.find(t => t.id === taskId)
    enqueue({
      url: `${apiBase}/${taskId}`,
      method: 'PUT',
      body: patch,
      label,
      // A status change carries the sub-tasks along (lib/task-cascade.js).
      optimistic: prev
        ? statusOptimistic(tasks, prev, patch, apiBase, canEditAll)
        : { entity: 'task', op: 'update', scope: apiBase, id: taskId, patch },
    })
  }

  // Closing a story with criteria outstanding is allowed — scope gets cut,
  // criteria get obsoleted — but it should never happen by accident, so every
  // path into `done` asks first. Returns false when the move should be dropped.
  function confirmAcceptance(task) {
    const unmet = unmetAcceptance(task)
    if (!unmet.length) return true
    const listed = unmet.slice(0, 5).map(i => '\u2022 ' + i.text).join('\n')
    const more = unmet.length > 5 ? '\n\u2022 \u2026and ' + (unmet.length - 5) + ' more' : ''
    return window.confirm(
      '\u201C' + task.title + '\u201D has ' + unmet.length + ' unmet acceptance '
      + (unmet.length === 1 ? 'criterion' : 'criteria') + ':\n\n' + listed + more
      + '\n\nMove it to Done anyway?'
    )
  }

  // 💬 on a card: the comments live in the task card.
  function openUpdates(e, task) {
    e.stopPropagation()
    openEdit(task)
  }

  // Only invite a drop the move would actually accept (role, points gate).
  function dropOk(status) {
    const t = draggingId && taskById[draggingId]
    if (!t || t.status === status) return false
    return canChangeStatus(t) && statusAllowedForUser(status, t) && !needsPoints(status, t) && !reviewBlockers(status, t, boardTasks).length && !hoursBlockers(status, t, boardTasks).length
  }

  // The body of a status move, with the hours a sub-task still needs (lib/subtask-hours.js).
  // null = don't move: cancelled, or it would close sub-tasks that have none.
  function hoursPatch(status, task) {
    const missing = hoursBlockers(status, task, boardTasks)
    if (missing.length) { alert(hoursMissingMessage(missing)); return null }
    if (!needsHours(status, task)) return { status }
    const hours = askHours(task)
    return hours === null ? null : { status, hours }
  }

  async function updateStatus(taskId, newStatus) {
    const task = boardTasks.find(t => t.id === taskId)
    if (!task || task.status === newStatus) return
    if (!canChangeStatus(task)) return
    if (!statusAllowedForUser(newStatus, task)) {
      alert('You are not allowed to move tasks to this status.')
      return
    }
    if (needsPoints(newStatus, task)) { alert(POINTS_NEEDED); return }
    { const open = reviewBlockers(newStatus, task, boardTasks); if (open.length) { alert(subtasksOpenMessage(open)); return } }
    const patch = hoursPatch(newStatus, task)
    if (!patch) return
    if (newStatus === 'done' && !confirmAcceptance(task)) return
    // The wait here is the card's leave animation, not the database.
    setAnimatingOut(prev => new Set([...prev, taskId]))
    enqueueUpdate(taskId, patch, `Move “${task.title}” to ${newStatus}`)
    await new Promise(r => setTimeout(r, 180))
    setAnimatingOut(prev => { const s = new Set(prev); s.delete(taskId); return s })
  }

  function reorderColumn(status, orderedIds) {
    const draggedId = orderedIds[0] // any id in this column works as the path param
    const patches = Object.fromEntries(orderedIds.map((id, i) => [id, { boardOrder: i }]))
    enqueue({
      url: `${apiBase}/${draggedId}`,
      method: 'PATCH',
      body: { action: 'boardReorder', status, orderedIds },
      label: 'Reorder column',
      optimistic: { entity: 'task', op: 'updateMany', scope: apiBase, patches },
    })
  }

  // Task drag
  function onDragStart(e, taskId) {
    // Only stories travel the board; a sub-task's status is set from its row.
    if (taskById[taskId]?.parentId) { e.preventDefault(); return }
    dragTypeRef.current = 'task'
    setDraggingId(taskId)
    e.dataTransfer.effectAllowed = 'move'
    e.stopPropagation()
  }

  function onDragOver(e, status) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverStatus(status)
  }

  function onDrop(e, status) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    if (draggingId) updateStatus(draggingId, status)
    setDraggingId(null)
    setDragOverStatus(null)
    setDragOverCard(null)
    dragTypeRef.current = null
  }

  // Within-column card drop target
  function onCardDragOver(e, task) {
    if (dragTypeRef.current !== 'task' || draggingId === task.id) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    const r = e.currentTarget.getBoundingClientRect()
    const pos = (e.clientY - r.top) / r.height < 0.5 ? 'before' : 'after'
    setDragOverCard(prev => (prev?.id === task.id && prev?.pos === pos) ? prev : { id: task.id, pos })
  }

  function onCardDrop(e, targetTask, colStatus) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    e.stopPropagation()
    const dragged = taskById[draggingId]
    const pos = dragOverCard?.pos
    setDragOverCard(null)
    setDragOverStatus(null)
    const id = draggingId
    setDraggingId(null)
    dragTypeRef.current = null
    if (!dragged || dragged.id === targetTask.id) return
    if (dragged.status !== colStatus) {
      // cross-column drop on a card → move to that column (appended)
      updateStatus(id, colStatus)
      return
    }
    const ids = getColTasks(colStatus).map(t => t.id)
    const from = ids.indexOf(id)
    if (from !== -1) ids.splice(from, 1)
    let idx = ids.indexOf(targetTask.id)
    if (idx === -1) idx = ids.length
    if (pos === 'after') idx += 1
    ids.splice(idx, 0, id)
    reorderColumn(colStatus, ids)
  }

  function onDragEnd() {
    setDraggingId(null)
    setDragOverStatus(null)
    setDragOverCard(null)
    setDraggingColStatus(null)
    setDragOverColStatus(null)
    dragTypeRef.current = null
  }

  // Column drag (reorder) — super admin only; the order is shared by all users.
  function onColDragStart(e, status) {
    if (!canEditColumns) return
    dragTypeRef.current = 'col'
    setDraggingColStatus(status)
    e.dataTransfer.effectAllowed = 'move'
    e.stopPropagation()
  }

  function onColDragOver(e, status) {
    if (dragTypeRef.current !== 'col') return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverColStatus(status)
  }

  function onColDrop(e, toStatus) {
    if (dragTypeRef.current !== 'col') return
    e.preventDefault()
    if (canEditColumns && draggingColStatus && draggingColStatus !== toStatus) {
      const arr = [...columns]
      const fromIdx = arr.findIndex(c => c.status === draggingColStatus)
      const toIdx = arr.findIndex(c => c.status === toStatus)
      if (fromIdx !== -1 && toIdx !== -1) {
        const [col] = arr.splice(fromIdx, 1)
        arr.splice(toIdx, 0, col)
        commitColumns(arr)
      }
    }
    setDraggingColStatus(null)
    setDragOverColStatus(null)
    dragTypeRef.current = null
  }

  // Column CRUD — super admin only, and every change is global.
  function addColumn() {
    if (!canEditColumns || !newColForm.label.trim()) return
    const status = slugify(newColForm.label.trim(), columns.map(c => c.status))
    commitColumns([...columns, { status, label: newColForm.label.trim(), color: newColForm.color }])
    setNewColForm({ label: '', color: COL_COLORS[0] })
    setAddingCol(false)
  }

  function startRenameCol(status, currentLabel) {
    if (!canEditColumns) return
    setEditingColStatus(status)
    setEditingColLabel(currentLabel)
  }

  function commitRenameCol(status) {
    if (canEditColumns && editingColLabel.trim()) {
      commitColumns(columns.map(c => c.status === status ? { ...c, label: editingColLabel.trim() } : c))
    }
    setEditingColStatus(null)
    setEditingColLabel('')
  }

  function changeColColor(status, color) {
    if (!canEditColumns) return
    commitColumns(columns.map(c => c.status === status ? { ...c, color } : c))
  }

  // A column holding work is never deleted. Counted against `tasks` rather than
  // `boardTasks` so an archived card still protects its column — and the server
  // re-checks across every version (this board only ever sees one), so an empty
  // count here is a fast path, not the guarantee.
  // Deleting asks where the column's work goes: the server moves every task in it
  // (all versions, archived too) before dropping the column — sub-tasks snap onto
  // their own statuses. The count here is this board's only; the server's is total.
  const [deletingCol, setDeletingCol] = useState(null)   // { status, label, count, to, busy, error }
  // Esc closes the board's own small dialogs (task settings, delete column) like
  // every other dialog in the app. Not while a column delete is in flight.
  const deleteBusy = !!deletingCol?.busy
  useEffect(() => {
    if (!showAclMgr && !deletingCol) return
    const onKey = e => {
      if (e.key !== 'Escape') return
      if (deletingCol) { if (!deleteBusy) setDeletingCol(null) } else setShowAclMgr(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showAclMgr, !!deletingCol, deleteBusy]) // eslint-disable-line react-hooks/exhaustive-deps
  function deleteColumn(status) {
    if (!canEditColumns) return
    if (columns.length <= 1) {
      setColError('A board needs at least one column.')
      return
    }
    const col = columns.find(c => c.status === status)
    const others = columns.filter(c => c.status !== status)
    // QA columns (qa-…, review) default to In review — they hold work waiting on QA.
    const qaLike = /^qa-/.test(status) || status === 'review'
    const to = ((qaLike && others.find(c => c.status === 'in-review')) || others.find(c => c.status === 'todo') || others[0]).status
    setDeletingCol({ status, label: col?.label || status, count: tasks.filter(t => t.status === status).length, to, busy: false, error: '' })
  }
  async function confirmDeleteColumn() {
    const d = deletingCol
    if (!d) return
    setDeletingCol({ ...d, busy: true, error: '' })
    try {
      await commitColumns(columns.filter(c => c.status !== d.status), { [d.status]: d.to })
      setDeletingCol(null)
      onColumnTasksMoved?.()
    } catch (e) {
      setDeletingCol({ ...d, busy: false, error: e.message || 'Could not delete the column' })
    }
  }

  function sortBoard(arr) {
    return arr.sort((a, b) => (a.boardOrder ?? a.order) - (b.boardOrder ?? b.order))
  }

  // Stories in this column: those that match, plus those shown as context for a
  // matching sub-task.
  function getColTasks(status) {
    return sortBoard(boardTasks.filter(t => !t.parentId && t.status === status && (visibleIds.has(t.id) || contextRootIds.has(t.id))))
  }

  // Walk parentId chain to the top-level card. Grandchildren (sub-of-sub) must
  // group under their top-level ancestor, else the board (which only draws
  // top-level cards) never renders them anywhere.
  function topAncestorId(taskId) {
    let cur = taskById[taskId]
    const seen = new Set()
    while (cur && cur.parentId && taskById[cur.parentId] && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = taskById[cur.parentId]
    }
    return cur ? cur.id : taskId
  }

  // Every sub-task under a story, in tree order with its depth — the rows drawn under
  // the story card. A matched story lists them all; a context story only the matches.
  function storySubtasks(rootId) {
    const showAll = visibleIds.has(rootId)
    const out = []
    const walk = (id, depth) => {
      for (const child of boardTasks.filter(t => t.parentId === id).sort((a, b) => a.order - b.order)) {
        if (showAll || visibleIds.has(child.id)) out.push({ task: child, depth })
        walk(child.id, depth + 1)
      }
    }
    walk(rootId, 0)
    return out
  }

  // The Sub-tasks view: every sub-task that matches, in story order. A search on the
  // story's title or ID finds its sub-tasks too.
  function subtaskCards() {
    const out = []
    const kids = {}
    for (const t of boardTasks) if (t.parentId) (kids[t.parentId] = kids[t.parentId] || []).push(t)
    const walk = (id, story, seen) => {
      for (const task of (kids[id] || []).sort((a, b) => a.order - b.order)) {
        if (seen.has(task.id)) continue
        seen.add(task.id)
        const hit = visibleIds.has(task.id) || (kbSearchQ && !kbPersonQuery && matchesFilters({ ...task, title: `${task.title} ${taskLabel(story)} ${story.title}` }))
        if (hit) out.push({ task, story, qaNote: reworkNote(task, pid => taskById[pid])?.note || '' })
        walk(task.id, story, seen)
      }
    }
    for (const story of sortBoard(boardTasks.filter(t => !t.parentId))) walk(story.id, story, new Set([story.id]))
    return out
  }

  function setSubtaskStatus(task, status) {
    updateStatus(task.id, status)
  }

  // All transitive descendants of a top-level card (not just direct children),
  // so deeply nested sub-tasks show up in the progress badge and on the board.
  function getChildrenOf(taskId) {
    return boardTasks
      .filter(t => t.parentId && topAncestorId(t.id) === taskId)
      .sort((a, b) => a.order - b.order)
  }

  // --- Swimlanes ---
  // A lane is a *root* task, never a mid-level parent: nesting lanes inside lanes
  // is unreadable, and this data nests arbitrarily deep. Everything below a root
  // is a flat card in the lane, placed by its own category and status.
  const LOOSE_LANE = '__none'

  // Every rail row is the same height whatever it holds, so the grid stays a grid
  // and a lane with one busy cell does not tower over its neighbours. Cards past
  // this point live behind the "+N more" chip.
  const SWIM_CELL_VISIBLE = 1

  function swimLanes() {
    const byRoot = new Map()
    const stray = []
    for (const t of visibleTasks) {
      if (!t.parentId) continue
      const top = topAncestorId(t.id)
      // A task whose parent chain is broken resolves to itself — it has nowhere to
      // nest, so it belongs with the unparented cards rather than nowhere at all.
      if (top === t.id) { stray.push(t); continue }
      if (!byRoot.has(top)) byRoot.set(top, [])
      byRoot.get(top).push(t)
    }
    const roots = boardTasks.filter(t => !t.parentId)
    const lanes = sortBoard(roots.filter(r => byRoot.has(r.id)))
      .map(r => ({ root: r, cards: byRoot.get(r.id) }))
    const laneIds = new Set(lanes.map(l => l.root.id))
    // Roots with no visible descendants are cards, not lanes — otherwise a flat
    // project renders as one empty seven-column lane per task.
    const loose = sortBoard([
      ...visibleTasks.filter(t => !t.parentId && !laneIds.has(t.id)),
      ...stray,
    ])
    return { lanes, loose }
  }

  // Rails shown inside an open lane: every configured category (so each is a drop
  // target even at zero), plus Uncategorised only when something is actually in it.
  function railsFor(cards) {
    // No sub-lane axis: the lane body is a single row of status cells, and
    // `null` is the rail id that means "every card in this lane, uncategorised
    // or not". Distinct from '', which is the Uncategorised rail.
    if (subLane === 'none') return [{ id: null, name: null, color: null }]
    const rails = categories.map(c => ({ id: c.id, name: c.name, color: c.color, orphan: c.orphan }))
    if (cards.some(t => !catOf(t))) rails.push({ id: '', name: 'Uncategorised', color: null })
    return railRollups(rails.length ? rails : [{ id: '', name: 'Uncategorised', color: null }], cards, catOf)
  }

  function swimCell(cards, railId, status) {
    return sortBoard(cards.filter(t =>
      (railId === null || (catOf(t) || '') === railId) && (t.status || 'todo') === status
    ))
  }

  const swimKey = (rootId, railId, status) => `${rootId}|${railId === null ? '*' : railId}|${status}`

  function onSwimDrop(e, rootId, railId, status) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    e.stopPropagation()
    const id = draggingId
    const dragged = taskById[id]
    setDraggingId(null)
    setSwimOver(null)
    setDragOverStatus(null)
    dragTypeRef.current = null
    if (!dragged) return

    // One gesture, up to three fields — but only the ones that actually changed.
    const patch = {}
    if ((dragged.status || 'todo') !== status) patch.status = status
    // railId null => rails are switched off, so this gesture says nothing about
    // the card's category and must leave it alone.
    if (railId !== null && (catOf(dragged) || '') !== railId) patch.category = railId || null
    const curLane = dragged.parentId ? topAncestorId(dragged.id) : null
    const nextLane = rootId === LOOSE_LANE ? null : rootId
    if (curLane !== nextLane) {
      if (nextLane === dragged.id) return   // a task cannot be its own parent
      patch.parentId = nextLane
    }
    if (!Object.keys(patch).length) return

    if ('status' in patch && !statusAllowedForUser(patch.status, { parentId: patch.parentId ?? dragged.parentId })) {
      alert('You are not allowed to set this status.')
      return
    }
    if ('status' in patch && needsPoints(patch.status, { parentId: 'parentId' in patch ? patch.parentId : dragged.parentId, points: dragged.points })) {
      alert(POINTS_NEEDED)
      return
    }
    if ('status' in patch) {
      const open = reviewBlockers(patch.status, { ...dragged, parentId: 'parentId' in patch ? patch.parentId : dragged.parentId }, boardTasks)
      if (open.length) { alert(subtasksOpenMessage(open)); return }
    }
    // Assignees may move their own card between columns; changing its category or
    // its story is an edit, which is admin-only.
    if (!canEditAll && Object.keys(patch).some(k => k !== 'status')) {
      alert('Only an admin can change a task’s category or story.')
      return
    }
    // Landing in a new lane *and* a new rail rewrites both axes at once. That is
    // the one move worth stopping for.
    if ('parentId' in patch && 'category' in patch) {
      const laneName = nextLane ? (taskById[nextLane]?.title || 'another story') : 'No story'
      const railName = railId ? (catById[railId]?.name || railId) : 'Uncategorised'
      if (!confirm(`Move “${dragged.title}” to ${laneName} › ${railName}?`)) return
    }
    // Closing sub-tasks without hours, or a started card landing under a story with none.
    if ('status' in patch) {
      const missing = hoursBlockers(patch.status, dragged, boardTasks)
      if (missing.length) { alert(hoursMissingMessage(missing)); return }
    }
    const landing = { ...dragged, ...patch }
    if (('status' in patch || patch.parentId) && needsHours(landing.status, landing)) {
      const hours = askHours(dragged)
      if (hours === null) return
      patch.hours = hours
    }
    enqueueUpdate(id, patch, `Move “${dragged.title}”`)
  }

  // Dropping *onto a card* inside a swim cell. Two different gestures land here:
  // reordering among the cards already in this cell, and a card arriving from
  // somewhere else that happened to land on a card rather than on empty space.
  // Only the first is a reorder; the second is the cell's move, so it delegates
  // rather than quietly rewriting boardOrder on a task that never joined the cell.
  function onSwimCardDrop(e, targetTask, status, swim) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    e.stopPropagation()
    const id = draggingId
    const pos = dragOverCard?.pos
    setDragOverCard(null)
    if (!id || id === targetTask.id) {
      setDraggingId(null)
      setSwimOver(null)
      dragTypeRef.current = null
      return
    }
    // From another cell → let the cell's own rules decide what gets written
    // (status, category, story). onSwimDrop clears the drag state itself.
    if (!swim.ids.includes(id)) {
      onSwimDrop(e, swim.rootId, swim.railId, status)
      return
    }
    const ids = swim.ids.filter(x => x !== id)
    let idx = ids.indexOf(targetTask.id)
    if (idx === -1) idx = ids.length
    if (pos === 'after') idx += 1
    ids.splice(idx, 0, id)
    setDraggingId(null)
    setSwimOver(null)
    dragTypeRef.current = null
    reorderColumn(status, ids)
  }

  function onSwimDragOver(e, rootId, railId, status) {
    if (dragTypeRef.current !== 'task') return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const key = swimKey(rootId, railId, status)
    setSwimOver(prev => (prev === key ? prev : key))
  }

  // One grid template for the header row and every rail, so the columns line up
  // across every lane without repeating the column labels on each one. With rails
  // off there is no gutter to reserve, so the statuses take the full width.
  // Fixed column tracks, never `1fr`. The board is `min-width: max-content` so it
  // can be wider than its scroller — and under max-content sizing a `1fr` track
  // resolves to its content, so one long task title stretched its whole column to
  // fit on a single line and pushed every other status off-screen.
  const swimGrid = {
    gridTemplateColumns: subLane === 'none'
      ? `repeat(${columns.length}, var(--swim-col-w))`
      : `var(--swim-rail-w) repeat(${columns.length}, var(--swim-col-w))`,
  }

  function railTitle(rail) {
    if (rail.orphan) return 'This category is no longer configured'
    const lines = [`${rail.name} — ${RAIL_STATE_LABEL[rail.state]}`]
    if (rail.total) lines.push(`${rail.done} of ${rail.total} done`)
    if (rail.waitingOn.length) lines.push(`Waiting on ${rail.waitingOn.join(', ')}`)
    return lines.join('\n')
  }

  // How many cards a lane keeps behind its "+N more" chips at the default cap.
  // Drives the lane's own expand chip, so it can say what expanding will reveal.
  function laneHiddenCount(cards) {
    let hidden = 0
    for (const rail of railsFor(cards)) {
      for (const col of columns) {
        const len = swimCell(cards, rail.id, col.status).length
        if (len > SWIM_CELL_VISIBLE) hidden += len - SWIM_CELL_VISIBLE
      }
    }
    return hidden
  }

  function renderSwimRail(rootId, rail, cards, expanded) {
    return (
      <div
        className={`swim-rail${expanded ? ' swim-rail--expanded' : ''}`}
        style={swimGrid}
        key={`${rootId}|${rail.id === null ? '*' : rail.id}`}
      >
        {rail.id !== null && (
          <div
            className={[
              'swim-rail-label',
              rail.id ? '' : 'swim-rail-label--none',
              `swim-rail-label--${rail.state}`,
            ].filter(Boolean).join(' ')}
            style={rail.color ? { borderLeftColor: rail.color } : undefined}
            title={railTitle(rail)}
          >
            <div className="swim-rail-top">
              <span className="swim-rail-name">{rail.name}</span>
              <span className="swim-rail-count">{rail.done}/{rail.total}</span>
            </div>
            <span className="swim-rail-meter" aria-hidden="true">
              <span className="swim-rail-meter-fill" style={{ width: `${rail.pct}%` }} />
            </span>
            <span className={`swim-rail-state swim-rail-state--${rail.state}`}>
              {RAIL_STATE_LABEL[rail.state]}
            </span>
          </div>
        )}
        {columns.map(col => {
          const cell = swimCell(cards, rail.id, col.status)
          const hot = swimOver === swimKey(rootId, rail.id, col.status)
          const swim = { rootId, railId: rail.id, ids: cell.map(t => t.id) }
          return (
            <div
              key={col.status}
              className={`swim-cell${hot ? ' swim-cell--over' : ''}${cell.length ? '' : ' swim-cell--empty'}`}
              onDragOver={e => onSwimDragOver(e, rootId, rail.id, col.status)}
              onDrop={e => onSwimDrop(e, rootId, rail.id, col.status)}
              onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSwimOver(null) }}
            >
              {(expanded ? cell : cell.slice(0, SWIM_CELL_VISIBLE))
                .map(t => renderTaskCard(t, col, { orphan: true, flat: true, swim }))}
              {!expanded && cell.length > SWIM_CELL_VISIBLE && (
                <button
                  type="button"
                  className="swim-more"
                  title={`${cell.length} tasks here — click to manage them`}
                  aria-label={`Show all ${cell.length} tasks in ${col.label}`}
                  onClick={() => setCellPeek({
                    rootId,
                    railId: rail.id,
                    status: col.status,
                    laneTitle: rootId === LOOSE_LANE ? 'No story' : (taskById[rootId]?.title || 'Story'),
                    railName: rail.id === null ? null : (rail.name || 'Uncategorised'),
                  })}
                >
                  +{cell.length - SWIM_CELL_VISIBLE}
                  <span className="swim-more-word">more</span>
                </button>
              )}
              {/* One click, three fields already answered. Hover-revealed: at
                  forty rails a permanent + in every cell is all anyone sees. */}
              {canAddTaskUnder(rootId === LOOSE_LANE ? null : taskById[rootId]) && (
                <button
                  className="swim-cell-add"
                  onMouseDown={e => e.stopPropagation()}
                  onClick={() => openCellAdd(rootId, rail.id, col.status)}
                  title={`Add a task to ${rootId === LOOSE_LANE ? 'no story' : (taskById[rootId]?.title || 'this story')}${rail.id === null ? '' : ` › ${rail.name || 'Uncategorised'}`} › ${col.label}`}
                  aria-label={`Add a task to ${col.label}${rail.id === null ? '' : ` › ${rail.name || 'Uncategorised'}`}`}
                >+</button>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  // Recomputed from the cell's coordinates on every render rather than captured
  // when the popup opened, so a status change made inside the popup takes the
  // task out of the list exactly as it takes it out of the cell behind.
  function cellPeekTasks(peek) {
    const { lanes, loose } = swimLanes()
    const cards = peek.rootId === LOOSE_LANE
      ? loose
      : (lanes.find(l => l.root.id === peek.rootId)?.cards || [])
    return swimCell(cards, peek.railId, peek.status)
  }

  function renderCellPeek() {
    const col = columns.find(c => c.status === cellPeek.status)
    return (
      <CellPeekModal
        tasks={cellPeekTasks(cellPeek)}
        columns={columns}
        statusLabel={col?.label || cellPeek.status}
        statusColor={col?.color}
        laneTitle={cellPeek.laneTitle}
        railName={cellPeek.railName}
        taskPrefix={taskPrefix}
        formatDate={formatDate}
        isOverdue={isOverdue}
        labelById={labelById}
        subCount={t => {
          const kids = getDescendantsOf(t.id).filter(k => k.status !== 'obsolete')
          return { done: kids.filter(k => k.status === 'done').length, total: kids.length }
        }}
        canSetStatus={canChangeStatus}
        statusAllowed={statusAllowedForUser}
        onSetStatus={(t, next) => {
          if (!statusAllowedForUser(next, t)) { alert('You are not allowed to set this status.'); return }
          if (needsPoints(next, t)) { alert(POINTS_NEEDED); return }
          { const open = reviewBlockers(next, t, boardTasks); if (open.length) { alert(subtasksOpenMessage(open)); return } }
          const patch = hoursPatch(next, t)
          if (!patch) return
          if (next === 'done' && !confirmAcceptance(t)) return
          enqueueUpdate(t.id, patch, `Move “${t.title}”`)
        }}
        onOpen={t => { setCellPeek(null); openEdit(t) }}
        onClose={() => setCellPeek(null)}
      />
    )
  }

  function renderSwimBoard(board) {
    const { lanes, loose } = board
    if (!lanes.length && !loose.length) {
      return <div className="kanban-empty">No tasks match the current filters.</div>
    }
    return (
      <div
        ref={boardWrapperRef}
        className="swim-board-wrapper"
        onMouseDown={onBoardMouseDown}
        onMouseMove={onBoardMouseMove}
        onMouseUp={onBoardMouseUp}
        onMouseLeave={onBoardMouseUp}
      >
        <div className="swim-board">
          {/* Same column CRUD the plain board offers, on the same shared layout:
              rename, recolour, delete and drag-to-reorder, super admin only. */}
          <div className="swim-head" style={swimGrid}>
            {subLane !== 'none' && <div className="swim-head-corner">Category</div>}
            {columns.map(col => {
              const renaming = editingColStatus === col.status
              return (
                <div
                  key={col.status}
                  className={`swim-head-col${dragOverColStatus === col.status ? ' swim-head-col--drag-over' : ''}${draggingColStatus === col.status ? ' swim-head-col--dragging' : ''}`}
                  // Dragging must be off while the rename input is live, or the
                  // draggable ancestor swallows text selection inside it.
                  draggable={canEditColumns && !renaming}
                  onDragStart={e => onColDragStart(e, col.status)}
                  onDragEnd={onDragEnd}
                  onDragOver={e => onColDragOver(e, col.status)}
                  onDrop={e => onColDrop(e, col.status)}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOverColStatus(null) }}
                  title={canEditColumns ? 'Drag to reorder — the order is shared by everyone' : undefined}
                >
                  {canEditColumns && <span className="kanban-col-drag-handle">⠿</span>}
                  <span
                    className="kanban-column-dot"
                    style={{ background: col.color, ...(canEditColumns ? { cursor: 'pointer' } : {}) }}
                    title={canEditColumns ? 'Change colour' : undefined}
                    onClick={e => {
                      if (!canEditColumns) return
                      e.stopPropagation()
                      setEditingColStatus(renaming ? null : col.status)
                      setEditingColLabel(col.label)
                    }}
                  />
                  {renaming ? (
                    <input
                      className="kanban-col-rename-input"
                      value={editingColLabel}
                      autoFocus
                      onChange={e => setEditingColLabel(e.target.value)}
                      onBlur={() => commitRenameCol(col.status)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') commitRenameCol(col.status)
                        if (e.key === 'Escape') { setEditingColStatus(null); setEditingColLabel('') }
                      }}
                      onClick={e => e.stopPropagation()}
                    />
                  ) : (
                    <span
                      className={canEditColumns ? 'kanban-col-label' : undefined}
                      title={canEditColumns ? 'Click to rename' : undefined}
                      onClick={e => { if (canEditColumns) { e.stopPropagation(); startRenameCol(col.status, col.label) } }}
                    >{col.label}</span>
                  )}
                  {canEditColumns && (
                    <button
                      className="kanban-col-delete-btn swim-head-del"
                      onMouseDown={e => e.stopPropagation()}
                      onClick={e => { e.stopPropagation(); deleteColumn(col.status) }}
                      title="Delete column"
                    >✕</button>
                  )}
                  {/* The swatches float out of the header: this grid track is shared
                      with every rail below, so the cell itself must not grow. */}
                  {canEditColumns && renaming && (
                    <div className="kanban-col-color-picker swim-head-colorpop" onClick={e => e.stopPropagation()}>
                      {COL_COLORS.map(c => (
                        <button
                          key={c}
                          className={`kanban-col-color-swatch${col.color === c ? ' active' : ''}`}
                          style={{ background: c }}
                          onMouseDown={e => e.stopPropagation()}
                          onClick={e => { e.stopPropagation(); changeColColor(col.status, c) }}
                          title={c}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {lanes.map(({ root, cards }) => {
            const collapsed = collapsedLanes.has(root.id)
            const expanded = expandedLanes.has(root.id)
            const hidden = laneHiddenCount(cards)
            // Obsolete work is out of the lane's progress (lib/obsolete.js).
            const live = cards.filter(t => t.status !== 'obsolete')
            const done = live.filter(t => t.status === 'done').length
            const pct = live.length ? Math.round((done / live.length) * 100) : 0
            const rootCol = columns.find(c => c.status === root.status)
            return (
              <div className="swim-lane" key={root.id}>
                {/* The story is the lane, never a card — its status and progress
                    live here instead of in a column. */}
                {/* The bar spans the whole board so its tint runs the full width,
                    but everything *in* it rides a sticky inner cluster — the board
                    is several screens wide, and a right-aligned progress chip on a
                    2000px bar is a progress chip nobody ever sees. */}
                <div className="swim-lane-bar">
                  <div className="swim-lane-bar-inner">
                    <button
                      type="button"
                      className="swim-lane-caret"
                      onClick={() => toggleLane(root.id)}
                      aria-expanded={!collapsed}
                      aria-label={`${collapsed ? 'Show' : 'Hide'} the tasks under “${root.title}”`}
                      title={collapsed ? 'Expand lane' : 'Collapse lane'}
                    >{collapsed ? '▶' : '▼'}</button>
                    {root.number && <span className="task-number">{root.number}</span>}
                    <span
                      className="swim-lane-title"
                      role="button"
                      tabIndex={0}
                      onClick={() => openEdit(root)}
                      onKeyDown={e => activateKey(e, () => openEdit(root))}
                      title="Open story"
                    >{root.title}</span>
                    <span className="swim-lane-kind">Story</span>
                    {/* Hue from data as --status-color; the wash and the ink are
                        derived in CSS so a yellow or orange column stays readable. */}
                    {rootCol && (
                      <span className="swim-lane-status" style={{ '--status-color': rootCol.color }}>{rootCol.label}</span>
                    )}
                    {(() => {
                      const { met, total } = acceptanceProgress(root)
                      if (!total) return null
                      return (
                        <span
                          className={`swim-lane-ac${met === total ? ' swim-lane-ac--met' : ''}`}
                          title={`Acceptance criteria: ${met} of ${total} met`}
                        >✓ {met}/{total} AC</span>
                      )
                    })()}
                    <span
                      className="swim-lane-prog"
                      title={`${pct}% of “${root.title}” complete`}
                    >
                      <span className="swim-lane-meter" aria-hidden="true">
                        <span className="swim-lane-meter-fill" style={{ width: `${pct}%` }} />
                      </span>
                      {done} / {cards.length} done
                    </span>
                    {root.assignees?.map(a => (
                      <PersonLink key={a} name={a} title={a} className="kanban-assignee-avatar swim-lane-avatar">
                        {a.charAt(0).toUpperCase()}
                      </PersonLink>
                    ))}
                    <button
                      className={`swim-lane-expand${expanded ? ' swim-lane-expand--on' : ''}`}
                      onClick={() => toggleLaneExpanded(root.id)}
                      aria-pressed={expanded}
                      title={expanded
                        ? 'Collapse this story — cap each cell and bring back the “+N more” chips'
                        : hidden
                          ? `Expand this story — show all ${cards.length} tasks (${hidden} behind “+N more”)`
                          : 'Expand this story — show every task in each cell'}
                    >
                      {expanded ? '⤡ Collapse' : `⤢ Expand${hidden ? ` +${hidden}` : ''}`}
                    </button>
                  </div>
                </div>
                {!collapsed && railsFor(cards).map(rail => renderSwimRail(root.id, rail, cards, expanded))}
              </div>
            )
          })}

          {loose.length > 0 && (
            <div className="swim-lane">
              <div className="swim-lane-bar swim-lane-bar--loose">
                <div className="swim-lane-bar-inner">
                  <button
                    type="button"
                    className="swim-lane-caret"
                    onClick={() => toggleLane(LOOSE_LANE)}
                    aria-expanded={!collapsedLanes.has(LOOSE_LANE)}
                    aria-label={`${collapsedLanes.has(LOOSE_LANE) ? 'Show' : 'Hide'} the tasks with no story`}
                    title={collapsedLanes.has(LOOSE_LANE) ? 'Expand lane' : 'Collapse lane'}
                  >{collapsedLanes.has(LOOSE_LANE) ? '▶' : '▼'}</button>
                  <span className="swim-lane-title swim-lane-title--loose">No story</span>
                  <span className="swim-lane-prog">{loose.length} task{loose.length !== 1 ? 's' : ''}</span>
                  {(() => {
                    const expanded = expandedLanes.has(LOOSE_LANE)
                    const hidden = laneHiddenCount(loose)
                    return (
                      <button
                        className={`swim-lane-expand${expanded ? ' swim-lane-expand--on' : ''}`}
                        onClick={() => toggleLaneExpanded(LOOSE_LANE)}
                        aria-pressed={expanded}
                        title={expanded
                          ? 'Collapse — cap each cell and bring back the “+N more” chips'
                          : hidden
                            ? `Expand — show all ${loose.length} tasks (${hidden} behind “+N more”)`
                            : 'Expand — show every task in each cell'}
                      >
                        {expanded ? '⤡ Collapse' : `⤢ Expand${hidden ? ` +${hidden}` : ''}`}
                      </button>
                    )
                  })()}
                  {canAddRootTask && (
                    <button
                      className="swim-lane-add"
                      onMouseDown={e => e.stopPropagation()}
                      onClick={() => openCellAdd(LOOSE_LANE, null, columns[0]?.status || 'todo')}
                      title="Add a task that belongs to no story"
                    >+ Add task</button>
                  )}
                </div>
              </div>
              {!collapsedLanes.has(LOOSE_LANE) && railsFor(loose).map(rail =>
                renderSwimRail(LOOSE_LANE, rail, loose, expandedLanes.has(LOOSE_LANE)))}
            </div>
          )}
        </div>
      </div>
    )
  }

  // Solid when the card owns the category, outlined when it only inherits it from
  // an ancestor — same distinction the list view draws.
  function renderCardCategory(task) {
    const id = catOf(task)
    if (!id) return null
    const def = catById[id]
    const own = !!task.category
    return (
      <span
        className={`task-cat-chip${own ? '' : ' task-cat-chip--inherited'}${def ? '' : ' task-cat-chip--orphan'}`}
        style={def && own ? { background: def.color } : def ? { color: def.color, borderColor: def.color } : undefined}
        title={own ? 'Category' : 'Inherited from a parent task'}
      >
        {def?.name || id}
      </span>
    )
  }

  function renderCardLabels(task) {
    const ids = Array.isArray(task.labelIds) ? task.labelIds : []
    if (!ids.length) return null
    return (
      <div className="kanban-card-labels">
        {ids.map(id => {
          const l = labelById[id]
          if (!l) return null
          return <span key={id} className="kanban-label-chip" style={{ background: l.color }} title={l.name}>{l.name}</span>
        })}
      </div>
    )
  }

  // Every descendant of any task (getChildrenOf only answers for top-level cards).
  function getDescendantsOf(taskId) {
    const out = []
    const stack = [taskId]
    const seen = new Set()
    while (stack.length) {
      const id = stack.pop()
      for (const t of boardTasks) {
        if (t.parentId === id && !seen.has(t.id)) { seen.add(t.id); out.push(t); stack.push(t.id) }
      }
    }
    return out
  }

  // One renderer for parents and children alike: a child gets the identical card
  // body plus its child markers (indent rail, breadcrumb, sub badge, dimming).
  // `flat` is the swimlane board: hierarchy is already carried by the lane, so a
  // card must not also nest its same-column children underneath itself or every
  // sub-task would be drawn twice.
  function renderTaskCard(task, col, { depth = 0, orphan = false, flat = false, swim = null } = {}) {
    const isChild = depth > 0 || orphan
    const parent = task.parentId ? taskById[task.parentId] : null
    // Counted without obsolete sub-tasks (lib/obsolete.js): they are neither open nor done.
    const descendants = getDescendantsOf(task.id).filter(c => c.status !== 'obsolete')
    const doneDescendants = descendants.filter(c => c.status === 'done').length
    const overdue = isOverdue(task.dueDate)
    // Sent back from QA: the story's note, on the story and on its sub-tasks.
    const qaBack = reworkNote(task, id => taskById[id])
    // A swimlane card is a drop target even though it renders as a child: the cell
    // is its column, so reordering inside it is the same gesture as reordering a
    // top-level card in the plain board.
    const dropClass = (!isChild || swim) && dragOverCard?.id === task.id ? ` kanban-card--drop-${dragOverCard.pos}` : ''
    // Sub-tasks ride under their story as rows, never as cards of their own.
    const subs = flat || swim || task.parentId ? [] : storySubtasks(task.id)
    const isContext = !task.parentId && contextRootIds.has(task.id)
    const groupClass = [
      'kanban-card-group',
      isChild && !orphan ? 'kanban-card-group--child' : '',
      animatingOut.has(task.id) ? 'kanban-card-group--leaving' : '',
    ].filter(Boolean).join(' ')

    // A swimlane cell is one of seven-plus columns inside one of many lanes, so a
    // card there gets a fraction of the width a column-board card gets. It carries
    // only what the grid cannot already say: which task, how urgent, and which
    // labels it wears. Everything else — assignees, dates — is one
    // click away in the modal, and on the hover title so nothing is actually lost.
    if (swim) {
      const idLabel = task.number || (task.seq != null ? (taskPrefix ? `${taskPrefix}-${task.seq}` : `#${task.seq}`) : '')
      const swimLabels = (Array.isArray(task.labelIds) ? task.labelIds : []).map(id => labelById[id]).filter(Boolean)
      const hover = [
        task.title,
        swimLabels.length ? `Team: ${swimLabels.map(l => l.name).join(', ')}` : '',
        task.assignees?.length ? `Assigned: ${task.assignees.join(', ')}` : '',
        task.dueDate ? `${overdue ? 'OVERDUE ' : 'Due '}${formatDate(task.dueDate)}` : '',
        task.priority ? `${PRIORITY_LABEL[task.priority]} priority` : '',
        descendants.length ? `${doneDescendants}/${descendants.length} sub-tasks done` : '',
        qaBack ? `Sent back from QA: ${qaBack.note}` : '',
      ].filter(Boolean).join('\n')
      return (
        <div key={task.id} className={groupClass}>
          <div
            ref={task.id === focusTaskId ? focusCardRef : undefined}
            className={`kanban-card kanban-card--swim${swimLabels.length ? ' kanban-card--swim-labelled' : ''}${draggingId === task.id ? ' kanban-card--dragging' : ''}${dropClass}${task.id === focusTaskId ? ' kanban-card--focused' : ''}`}
            draggable={!task.parentId}
            role="button"
            tabIndex={0}
            title={hover}
            onClick={() => openEdit(task)}
            onKeyDown={e => activateKey(e, () => openEdit(task))}
            onContextMenu={e => handleCardContextMenu(e, task)}
            onDragStart={e => onDragStart(e, task.id)}
            onDragOver={e => onCardDragOver(e, task)}
            onDrop={e => onSwimCardDrop(e, task, col.status, swim)}
            onDragEnd={onDragEnd}
          >
            <div className="kanban-card-swim-top">
              <span className="kanban-card-swim-num">{idLabel}</span>
              {/* A card can be a parent itself — one lane deep is all the board
                  nests, so its own sub-tasks are only visible as this count. */}
              {descendants.length > 0 && (
                <span
                  className={`kanban-card-swim-prog${doneDescendants === descendants.length ? ' kanban-card-swim-prog--all' : ''}`}
                  title={`${doneDescendants} of ${descendants.length} sub-tasks done`}
                >{doneDescendants}/{descendants.length}</span>
              )}
              {task.priority && (
                <span
                  className="kanban-card-swim-dot"
                  style={{ background: PRIORITY_COLOR[task.priority] }}
                  role="img"
                  aria-label={`${PRIORITY_LABEL[task.priority]} priority`}
                />
              )}
            </div>
            <div className="kanban-card-title">{task.title}</div>
            {qaBack && <div className="card-qa-note">↩ QA: {qaBack.note}</div>}
            {/* Labels sit below the title, not above it: the title is what you
                scan for, and a row of colour on top of every card would win that
                fight every time. */}
            {swimLabels.length > 0 && (
              <div className="kanban-card-swim-labels">
                {swimLabels.map(l => (
                  <span
                    key={l.id}
                    className="kanban-label-chip kanban-label-chip--mini"
                    style={{ background: l.color }}
                    title={l.name}
                  >{l.name}</span>
                ))}
              </div>
            )}
          </div>
        </div>
      )
    }

    return (
      <div key={task.id} className={groupClass}>
        <div
          ref={task.id === focusTaskId ? focusCardRef : undefined}
          className={`kanban-card${isChild ? ' kanban-card--child' : ''}${isContext ? ' kanban-card--context' : ''}${draggingId === task.id ? ' kanban-card--dragging' : ''}${dropClass}${task.id === focusTaskId ? ' kanban-card--focused' : ''}`}
          draggable={!task.parentId}
          title={isContext ? 'Shown for its matching sub-tasks' : undefined}
          role="button"
          tabIndex={0}
          onClick={() => openEdit(task)}
          onKeyDown={e => activateKey(e, () => openEdit(task))}
          onContextMenu={e => handleCardContextMenu(e, task)}
          onDragStart={e => onDragStart(e, task.id)}
          onDragOver={isChild ? undefined : e => onCardDragOver(e, task)}
          onDrop={isChild ? undefined : e => onCardDrop(e, task, col.status)}
          onDragEnd={onDragEnd}
        >
          {isChild && parent && (
            <div
              className="kanban-card-parent-crumb"
              role="button"
              tabIndex={0}
              title={`Parent: ${parent.title}`}
              onClick={e => { e.stopPropagation(); openEdit(parent) }}
              onKeyDown={e => { e.stopPropagation(); activateKey(e, () => openEdit(parent)) }}
            >
              <span className="kanban-card-parent-crumb-arrow">↳</span>
              {parent.number && <span className="task-number" style={{ fontSize: 9 }}>{parent.number}</span>}
              <span className="kanban-card-parent-crumb-title">{parent.title}</span>
            </div>
          )}
          {renderCardLabels(task)}
          <div className="kanban-card-header">
            {renderCardCategory(task)}
            {/* One identifier per card: the task ID, or the tree number when there is
                no ID. A child card's "↳ parent" crumb already says it is a sub-task. */}
            {(task.seq != null || task.number) && <span className="task-id-badge" style={{ fontSize: 10 }}>{task.seq != null ? (taskPrefix ? `${taskPrefix}-${task.seq}` : `#${task.seq}`) : `#${task.number}`}</span>}
            <button
              type="button"
              className="kanban-card-edit-btn"
              onClick={e => openUpdates(e, task)}
              title="Comments"
              aria-label={`Comments on “${task.title}”`}
            >💬</button>
            <button
              type="button"
              className={`kanban-card-edit-btn${copiedId === task.id ? ' is-done' : ''}`}
              onClick={e => copyCardLink(e, task)}
              title={copiedId === task.id ? 'Link copied' : 'Copy link to this task'}
              aria-label={copiedId === task.id ? 'Link copied' : `Copy link to “${task.title}”`}
            >{copiedId === task.id ? '✓' : '🔗'}</button>
            {canEditAll && (
              <button
                type="button"
                className="kanban-card-edit-btn"
                onClick={e => { e.stopPropagation(); openEdit(task) }}
                title="Edit task"
                aria-label={`Edit “${task.title}”`}
              >✎</button>
            )}
          </div>
          <div className="kanban-card-title">{task.title}</div>
          {qaBack && (
            <div className="card-qa-note" title={`${qaBack.fromStory ? 'Story sent back' : 'Sent back'} from QA by ${qaBack.by || 'QA'}: ${qaBack.note}`}>
              ↩ QA: {qaBack.note}
            </div>
          )}
          <div className="kanban-card-meta">
            {/* Medium is the default — a chip on every card says nothing. */}
            {/* Tint pairs from the theme, not the raw hue: a slate/red ink on a
                dark card was the low-contrast half of every dark theme. */}
            {task.priority && task.priority !== 'medium' && (
              <span
                className={`task-meta-chip kanban-prio kanban-prio--${task.priority}`}
                title={`${PRIORITY_LABEL[task.priority]} priority`}
              >
                {PRIORITY_LABEL[task.priority]}
              </span>
            )}
            {task.dueDate && (
              <span
                className={`task-meta-chip${overdue ? ' task-due' : ''}`}
                title={`${overdue ? 'Overdue — was due' : 'Due'} ${formatDate(task.dueDate)}`}
              >
                {overdue ? '⚠ ' : ''}{formatDate(task.dueDate)}
              </span>
            )}
            {descendants.length > 0 && !subs.length && (
              <span className="task-meta-chip kanban-progress-chip">
                {doneDescendants}/{descendants.length} sub
              </span>
            )}
            {commentCount(task) > 0 && (
              <span
                className="task-meta-chip task-updates-badge"
                role="button"
                tabIndex={0}
                title={`${commentCount(task)} comment(s) — click to open`}
                aria-label={`${commentCount(task)} comment${commentCount(task) === 1 ? '' : 's'} — open`}
                onClick={e => openUpdates(e, task)}
                onKeyDown={e => { e.stopPropagation(); activateKey(e, () => openEdit(task)) }}
              >💬 {commentCount(task)}</span>
            )}
            {(() => {
              const { done, total } = checklistProgress(task)
              if (!total) return null
              return (
                <span
                  className={`task-meta-chip${done === total ? ' task-check-chip--complete' : ''}`}
                  title={`Checklist: ${done} of ${total} ticked`}
                >☑ {done}/{total}</span>
              )
            })()}
            {(() => {
              const { met, total } = acceptanceProgress(task)
              if (!total) return null
              return (
                <span
                  className={`task-meta-chip task-ac-chip${met === total ? ' task-ac-chip--met' : ''}`}
                  title={`Acceptance criteria: ${met} of ${total} met`}
                >✓ {met}/{total}</span>
              )
            })()}
            {task.assignees?.map(a => (
              <PersonLink key={a} name={a} title={a} className="kanban-assignee-avatar">
                {a.charAt(0).toUpperCase()}
              </PersonLink>
            ))}
          </div>
        </div>

        <SubtaskList
          items={subs}
          open={openSubsFor === task.id}
          onToggle={() => setOpenSubsFor(id => (id === task.id ? null : task.id))}
          onAdd={canAddTaskUnder(task) ? () => openSubAdd(task) : undefined}
          note={isContext ? `${subs.length} match${subs.length === 1 ? '' : 'es'}` : ''}
          onOpen={openEdit}
          onSetStatus={setSubtaskStatus}
          canSet={canChangeStatus}
          statusAllowed={statusAllowedForUser}
          label={t => (t.seq != null ? (taskPrefix ? `${taskPrefix}-${t.seq}` : `#${t.seq}`) : '')}
        />

        {/* With sub-tasks, "+ Add sub-task" lives in the open drawer. */}
        {canAddTaskUnder(task) && !subs.length && (
          <button
            className="kanban-add-subtask-btn kanban-add-subtask-btn--card"
            onClick={() => openSubAdd(task)}
          >+ sub-task</button>
        )}
      </div>
    )
  }

  // Built once here rather than inside renderSwimBoard: the toolbar's Expand all
  // needs the same lane list the board renders, and walking every task twice a
  // render to get it is a waste on a large board.
  const subtaskItems = subtaskView ? subtaskCards() : []
  const swimBoardData = layout === 'swimlanes' && !subtaskView ? swimLanes() : null
  const swimLaneIdList = swimBoardData
    ? [
      ...swimBoardData.lanes.map(l => l.root.id),
      ...(swimBoardData.loose.length ? [LOOSE_LANE] : []),
    ]
    : []
  const allLanesExpanded = swimLaneIdList.length > 0
    && swimLaneIdList.every(id => expandedLanes.has(id))
  const allLanesCollapsed = swimLaneIdList.length > 0
    && swimLaneIdList.every(id => collapsedLanes.has(id))

  return (
    <div>
      {/* Toolbar keeps only what is touched on every visit — add, search, the board
          axes and the expand/collapse pair. Everything else lives one click away in
          the Filters drawer, the same split the list view uses. */}
      <div className="kanban-filter-bar">
        <div className="kanban-view-toggle" role="group" aria-label="Cards on the board">
          {[['stories', 'Stories', 'One card per story, its sub-tasks folded under it'], ['subtasks', 'Sub-tasks', 'One card per sub-task']].map(([key, text, title]) => (
            <button key={key} type="button" className={`kanban-view-btn${cards === key ? ' active' : ''}`} aria-pressed={cards === key} title={title} onClick={() => chooseCards(key)}>{text}</button>
          ))}
        </div>
        {canAddRootTask && !subtaskView && (
          <button
            className="btn-add-task"
            style={{ fontSize: 12, padding: '5px 12px', whiteSpace: 'nowrap' }}
            onClick={() => subAddFor ? closeSubAdd() : openBoardAdd()}
            title="Add a task to this board"
          >
            {subAddFor ? 'Cancel' : '+ Add Task'}
          </button>
        )}
        <div className="search-bar" style={{ flex: 1, minWidth: 160 }}>
          <input
            className="form-input search-input"
            placeholder="Search tasks or people…"
            aria-label="Search tasks or people"
            value={kbSearch}
            onChange={e => setKbSearch(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && kbSearch) setKbSearch('') }}
          />
          {kbSearch && (
            <button type="button" className="btn-ghost search-clear" onClick={() => setKbSearch('')} title="Clear" aria-label="Clear search">&#x2715;</button>
          )}
        </div>
        {/* The board's three axes. Only the first is a real choice today —
            "None" is the plain column board. The other two are fixed selects
            rather than labels so the shape of the board is legible at a glance,
            and so swapping a sub-lane for Assignee or Sprint later is a new
            option rather than new chrome. */}
        {!subtaskView && <div className="swim-axes" role="group" aria-label="Board axes">
          {/* Each label wraps its select, so a pair stays together when the
              toolbar wraps on a phone (and the label names the control). */}
          <label className="swim-axis">
            <span className="swim-axes-label">Lanes</span>
            <select
              className="swim-axis-select"
              value={layout === 'swimlanes' ? 'story' : ''}
              onChange={e => chooseLayout(e.target.value === 'story' ? 'swimlanes' : 'columns')}
              title="One lane per story, or no lanes at all"
              aria-label="Lanes"
            >
              <option value="story">Story</option>
              <option value="">None</option>
            </select>
          </label>
          {/* Only with lanes on — it splits a lane. Columns are always statuses, so there
              is no picker for them. */}
          {layout === 'swimlanes' && (
            <label className="swim-axis">
              <span className="swim-axes-label">Sub-lanes</span>
              <select
                className="swim-axis-select"
                value={subLane}
                onChange={e => chooseSubLane(e.target.value)}
                title="Split each lane into category rails, or give it one row of statuses"
                aria-label="Sub-lanes"
              >
                <option value="category">Category</option>
                <option value="none">None</option>
              </select>
            </label>
          )}
        </div>}
        {/* Two different "all"s, so they are labelled by what they act on: one
            hides the tasks under every story, the other decides whether the
            tasks that *are* shown sit behind a "+N more" chip. */}
        {layout === 'swimlanes' && !subtaskView && (
          <div className="swim-bulk" role="group" aria-label="Expand and collapse">
            <button
              className="btn-ghost swim-expand-all"
              onClick={() => setAllLanesCollapsed(!allLanesCollapsed, swimLaneIdList)}
              disabled={!swimLaneIdList.length}
              aria-pressed={allLanesCollapsed}
              title={allLanesCollapsed
                ? 'Show the tasks under every story again'
                : 'Hide the tasks under every story — stories only'}
            >
              {allLanesCollapsed ? '⌄ Expand all stories' : '⌃ Collapse all stories'}
            </button>
            <button
              className="btn-ghost swim-expand-all"
              onClick={() => setAllLanesExpanded(!allLanesExpanded, swimLaneIdList)}
              disabled={!swimLaneIdList.length}
              aria-pressed={allLanesExpanded}
              title={allLanesExpanded
                ? 'Cap every cell again and bring back the “+N more” chips'
                : 'Show every task in every story — no “+N more” chips'}
            >
              {allLanesExpanded ? '⤡ Collapse all tasks' : '⤢ Expand all tasks'}
            </button>
          </div>
        )}
        <button
          className={`btn-ghost tt-filters-btn${kbFilterCount ? ' active' : ''}`}
          onClick={() => setShowKbFilters(true)}
          style={{ fontSize: 12, padding: '5px 10px', whiteSpace: 'nowrap' }}
          title="Status, priority, dates, team, categories and board settings"
        >
          ☰ Filters{kbFilterCount ? <span className="tt-filters-count">{kbFilterCount}</span> : null}
        </button>
        {hasKbFilters && (
          <button className="btn-ghost" style={{ whiteSpace: 'nowrap', fontSize: 12 }} onClick={clearKbFilters}>
            Clear
          </button>
        )}
        {boardTasks.length > 0 && (
          <span className="task-count-label">
            {subtaskView ? `${subtaskItems.length} sub-task${subtaskItems.length === 1 ? '' : 's'}` : hasKbFilters ? `${visibleTasks.length} of ${boardTasks.length}` : `${boardTasks.length} task${boardTasks.length !== 1 ? 's' : ''}`}
          </span>
        )}
      </div>

      <FilterSidebar
        open={showKbFilters}
        onClose={() => setShowKbFilters(false)}
        activeCount={kbFilterCount}
        onClear={clearKbFilters}
        footer={
          <>
            <span className="task-count-label">
              {hasKbFilters ? `${visibleTasks.length} of ${boardTasks.length} shown` : `${boardTasks.length} task${boardTasks.length !== 1 ? 's' : ''}`}
            </span>
            <button className="btn-add-task" style={{ fontSize: 12, padding: '5px 12px' }} onClick={() => setShowKbFilters(false)}>Done</button>
          </>
        }
      >
        <SidebarSection label="Status" count={kbStatuses.length} onClear={() => setKbStatuses([])}>
          <SidebarCheckList
            options={columns.map(c => ({ value: c.status, label: c.label }))}
            selected={kbStatuses}
            onToggle={toggleKbStatus}
            scroll
          />
        </SidebarSection>

        <SidebarSection label="Priority" count={kbPriorities.length} onClear={() => setKbPriorities([])}>
          <SidebarCheckList
            options={PRIORITY_ORDER.map(p => ({ value: p, label: p.charAt(0).toUpperCase() + p.slice(1) }))}
            selected={kbPriorities}
            onToggle={toggleKbPriority}
          />
        </SidebarSection>

        {categories.length > 0 && (
          <SidebarSection label="Category" count={kbCategories.length} onClear={() => setKbCategories([])}>
            <SidebarCheckList
              options={[...categories.map(c => ({ value: c.id, label: c.name })), { value: '', label: 'Uncategorised' }]}
              selected={kbCategories}
              onToggle={toggleKbCategory}
              scroll
            />
          </SidebarSection>
        )}

        {labels.length > 0 && (
          <SidebarSection label="Team" count={kbLabels.length} onClear={() => setKbLabels([])}>
            <SidebarCheckList
              options={labels.map(l => ({ value: l.id, label: l.name }))}
              selected={kbLabels}
              onToggle={toggleKbLabel}
              scroll
            />
          </SidebarSection>
        )}

        <SidebarSection label="Start date" count={kbStartFrom || kbStartTo ? 1 : 0} onClear={() => { setKbStartFrom(''); setKbStartTo('') }}>
          <div className="filter-sidebar-range">
            <input type="date" className="form-input tt-date-input" value={kbStartFrom} onChange={e => setKbStartFrom(e.target.value)} title="Start date from" />
            <span className="tt-date-filter-sep">–</span>
            <input type="date" className="form-input tt-date-input" value={kbStartTo} onChange={e => setKbStartTo(e.target.value)} title="Start date to" />
          </div>
        </SidebarSection>

        <SidebarSection label="Due date" count={(kbDueFrom || kbDueTo ? 1 : 0) + (kbDate ? 1 : 0)} onClear={() => { setKbDueFrom(''); setKbDueTo(''); setKbDate('') }}>
          <div className="filter-sidebar-range">
            <input type="date" className="form-input tt-date-input" value={kbDueFrom} onChange={e => setKbDueFrom(e.target.value)} title="Due date from" />
            <span className="tt-date-filter-sep">–</span>
            <input type="date" className="form-input tt-date-input" value={kbDueTo} onChange={e => setKbDueTo(e.target.value)} title="Due date to" />
          </div>
          <select
            className="form-input filter-select"
            style={{ width: '100%', marginTop: 6 }}
            value={kbDate}
            onChange={e => setKbDate(e.target.value)}
            title="Quick due-date window"
          >
            <option value="">All dates</option>
            <option value="overdue">Overdue</option>
            <option value="this-week">Due this week</option>
            <option value="this-month">Due this month</option>
            <option value="no-date">No due date</option>
          </select>
        </SidebarSection>

        {availableDueDates.length > 0 && (
          <SidebarSection label="Specific due dates" count={kbDueDates.length} onClear={() => setKbDueDates([])}>
            <SidebarCheckList
              options={availableDueDates.map(d => ({ value: d, label: formatIsoDate(d) }))}
              selected={kbDueDates}
              onToggle={toggleKbDueDate}
              scroll
            />
          </SidebarSection>
        )}

        {assignees.length > 0 && (
          <SidebarSection label="Person" count={kbPerson ? 1 : 0} onClear={() => setKbPerson('')}>
            <div className="search-bar" style={{ marginBottom: 0 }}>
              <input
                className="form-input search-input"
                list="kb-assignee-list"
                placeholder="Filter by person…"
                value={kbPerson}
                onChange={e => setKbPerson(e.target.value)}
                style={{ fontSize: 12, padding: '6px 28px 6px 10px' }}
              />
              {kbPerson && (
                <button className="btn-ghost search-clear" onClick={() => setKbPerson('')} title="Clear">&#x2715;</button>
              )}
              <datalist id="kb-assignee-list">
                {assignees.map(a => <option key={a.name} value={a.name} />)}
              </datalist>
            </div>
          </SidebarSection>
        )}

        <SidebarSection label="Tools">
          <div className="filter-sidebar-actions">
            <button
              className="btn-ghost"
              onClick={copyAllLinks}
              style={{ fontSize: 12, padding: '6px 10px' }}
              title="Copy a shareable link for every card shown"
            >
              {copiedAll ? `✓ Copied ${copiedAll}` : '🔗 Copy links'}
            </button>
            {slug && (
              <button
                className="btn-ghost"
                onClick={() => { setShowKbFilters(false); setShowCatMgr(true) }}
                style={{ fontSize: 12, padding: '6px 10px' }}
                title="Categories group work within a story (Frontend, Backend, UI/UX…)"
              >
                🗂 Categories{categories.length ? ` (${categories.length})` : ''}
              </button>
            )}
            {/* The plain board adds columns from the trailing "+ Add column" card;
                swimlanes have no such slot — the head is a grid track shared with
                every rail — so the entry point lives here instead. */}
            {canEditColumns && layout === 'swimlanes' && (
              <button
                className="btn-ghost"
                onClick={() => { setShowKbFilters(false); setAddingCol(true) }}
                style={{ fontSize: 12, padding: '6px 10px' }}
                title="Add a status column — the layout is shared by everyone"
              >
                ＋ Status column
              </button>
            )}
            {canEditAll && slug && (
              <button
                className="btn-ghost"
                onClick={() => { setShowKbFilters(false); openAclMgr() }}
                style={{ fontSize: 12, padding: '6px 10px' }}
                title="Task id prefix & assignee permissions"
              >
                ⚙ Task Settings
              </button>
            )}
          </div>
        </SidebarSection>
      </FilterSidebar>
      {deletingCol && (
        <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !deletingCol.busy) setDeletingCol(null) }}>
          <div className="kanban-modal" role="dialog" aria-modal="true" aria-label="Delete column">
            <div className="kanban-modal-header">
              <span>Delete “{deletingCol.label}”</span>
              <button className="kanban-modal-close" onClick={() => setDeletingCol(null)} disabled={deletingCol.busy} aria-label="Close">✕</button>
            </div>
            <div className="task-form">
              {deletingCol.error && <div className="kanban-col-error">{deletingCol.error}</div>}
              <p className="task-form-hint">Every task in this column — on this board {deletingCol.count ? `(${deletingCol.count} here)` : ''} and in every other version, archived ones too — moves to the column you pick. Sub-tasks move to the closest sub-task status.</p>
              <label className="task-form-date">
                <span className="task-form-date-label">Move its tasks to</span>
                <select className="form-input" value={deletingCol.to} onChange={e => setDeletingCol({ ...deletingCol, to: e.target.value })} disabled={deletingCol.busy}>
                  {columns.filter(c => c.status !== deletingCol.status).map(c => <option key={c.status} value={c.status}>{c.label}</option>)}
                </select>
              </label>
              <div className="sprint-modal-actions">
                <button className="btn-ghost" onClick={() => setDeletingCol(null)} disabled={deletingCol.busy}>Cancel</button>
                <button className="btn-primary" onClick={confirmDeleteColumn} disabled={deletingCol.busy}>{deletingCol.busy ? 'Moving…' : 'Move tasks and delete'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {colError && <div className="kanban-col-error">{colError}</div>}
      {canEditColumns && layout === 'swimlanes' && addingCol && (
        <div className="swim-add-col">
          <input
            className="form-input swim-add-col-name"
            placeholder="Status name *"
            value={newColForm.label}
            autoFocus
            onChange={e => setNewColForm(p => ({ ...p, label: e.target.value }))}
            onKeyDown={e => {
              if (e.key === 'Enter') addColumn()
              if (e.key === 'Escape') setAddingCol(false)
            }}
          />
          <div className="kanban-col-color-picker swim-add-col-colors">
            {COL_COLORS.map(c => (
              <button
                key={c}
                className={`kanban-col-color-swatch${newColForm.color === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => setNewColForm(p => ({ ...p, color: c }))}
                title={c}
              />
            ))}
          </div>
          <button className="btn-primary" style={{ fontSize: 12 }} onClick={addColumn} disabled={!newColForm.label.trim()}>Add status</button>
          <button className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setAddingCol(false)}>Cancel</button>
        </div>
      )}
      {subtaskView ? (
        <SubtaskBoard
          items={subtaskItems}
          columns={columns}
          label={taskLabel}
          filtering={hasKbFilters}
          canSet={canChangeStatus}
          statusAllowed={statusAllowedForUser}
          onMove={setSubtaskStatus}
          onOpen={openEdit}
          onContextMenu={handleCardContextMenu}
        />
      ) : layout === 'swimlanes' ? renderSwimBoard(swimBoardData) : (
      <div
        ref={boardWrapperRef}
        className="kanban-board-wrapper"
        onMouseDown={onBoardMouseDown}
        onMouseMove={onBoardMouseMove}
        onMouseUp={onBoardMouseUp}
        onMouseLeave={onBoardMouseUp}
      >
        <div className="kanban-board">
          {columns.map(col => {
            const colTasks = getColTasks(col.status)
            const isColDragging = draggingColStatus === col.status
            const isColDragOver = dragOverColStatus === col.status
            const isTaskDragOver = dragOverStatus === col.status
            return (
              <div
                key={col.status}
                className={`kanban-column${isTaskDragOver ? ' kanban-column--drag-over' : ''}${isColDragOver ? ' kanban-column--col-drag-over' : ''}${isColDragging ? ' kanban-column--col-dragging' : ''}`}
                onDragOver={e => {
                  onDragOver(e, col.status)
                  onColDragOver(e, col.status)
                }}
                onDrop={e => {
                  onDrop(e, col.status)
                  onColDrop(e, col.status)
                }}
                onDragLeave={e => {
                  if (!e.currentTarget.contains(e.relatedTarget)) {
                    setDragOverStatus(null)
                    setDragOverColStatus(null)
                  }
                }}
              >
                <div
                  className="kanban-column-header"
                  // Off while renaming — a draggable ancestor eats text selection
                  // inside the input.
                  draggable={canEditColumns && editingColStatus !== col.status}
                  onDragStart={e => onColDragStart(e, col.status)}
                  onDragEnd={onDragEnd}
                  title={canEditColumns ? 'Drag to reorder column (applies to everyone)' : undefined}
                >
                  <div className="kanban-column-title">
                    {canEditColumns && <span className="kanban-col-drag-handle">⠿</span>}
                    <span
                      className="kanban-column-dot"
                      style={{ background: col.color, ...(canEditColumns ? { cursor: 'pointer' } : {}) }}
                      title={canEditColumns ? 'Change color' : undefined}
                      onClick={e => {
                        if (!canEditColumns) return
                        e.stopPropagation()
                        setEditingColStatus(editingColStatus === col.status ? null : col.status)
                        setEditingColLabel(col.label)
                      }}
                    />
                    {editingColStatus === col.status ? (
                      <input
                        className="kanban-col-rename-input"
                        value={editingColLabel}
                        autoFocus
                        onChange={e => setEditingColLabel(e.target.value)}
                        onBlur={() => commitRenameCol(col.status)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') commitRenameCol(col.status)
                          if (e.key === 'Escape') { setEditingColStatus(null); setEditingColLabel('') }
                        }}
                        onClick={e => e.stopPropagation()}
                      />
                    ) : (
                      <span
                        className={canEditColumns ? 'kanban-col-label' : undefined}
                        title={canEditColumns ? 'Click to rename' : undefined}
                        onClick={e => { if (canEditColumns) { e.stopPropagation(); startRenameCol(col.status, col.label) } }}
                      >{col.label}</span>
                    )}
                    {(() => {
                      // Stories only — sub-tasks are counted on their story's card.
                      const all = boardTasks.filter(t => !t.parentId && t.status === col.status).length
                      const said = hasKbFilters
                        ? `${colTasks.length} of ${all} stories shown`
                        : `${colTasks.length} stor${colTasks.length === 1 ? 'y' : 'ies'}`
                      return (
                        <span className="kanban-column-count" title={said} aria-label={said}>
                          {colTasks.length}
                          {hasKbFilters ? `/${all}` : ''}
                        </span>
                      )
                    })()}
                  </div>
                  {(canAddRootTask || canEditColumns) && (
                    <div className="kanban-col-header-actions" onClick={e => e.stopPropagation()}>
                      {canAddRootTask && (
                        <button
                          type="button"
                          className={`kanban-add-btn${addingFor === col.status ? ' is-on' : ''}`}
                          onMouseDown={e => e.stopPropagation()}
                          onClick={() => addingFor === col.status ? setAddingFor(null) : startAdding(col.status)}
                          title={addingFor === col.status ? 'Close the form' : `Add a story to ${col.label} (full form)`}
                          aria-label={addingFor === col.status ? `Close the add form in ${col.label}` : `Add a story to ${col.label}`}
                          aria-expanded={addingFor === col.status}
                        >{addingFor === col.status ? '−' : '+'}</button>
                      )}
                      {canEditColumns && (
                        <button
                          type="button"
                          className="kanban-col-delete-btn"
                          onMouseDown={e => e.stopPropagation()}
                          onClick={() => deleteColumn(col.status)}
                          title="Delete column"
                          aria-label={`Delete column ${col.label}`}
                        >✕</button>
                      )}
                    </div>
                  )}
                </div>

                {/* Color swatches shown when editing column */}
                {editingColStatus === col.status && (
                  <div className="kanban-col-color-picker" onClick={e => e.stopPropagation()}>
                    {COL_COLORS.map(c => (
                      <button
                        key={c}
                        className={`kanban-col-color-swatch${col.color === c ? ' active' : ''}`}
                        style={{ background: c }}
                        onMouseDown={e => e.stopPropagation()}
                        onClick={e => { e.stopPropagation(); changeColColor(col.status, c) }}
                        title={c}
                      />
                    ))}
                  </div>
                )}

                {addingFor === col.status && addForm && (
                  <div className="kanban-add-form">
                    {/* The same composer the list uses. Quick mode only decides
                        what starts folded — a column is 280px wide, so the full
                        field set opens behind "More options" rather than on top
                        of the cards. */}
                    <TaskForm
                      initial={addForm.initial}
                      onSave={saveNew}
                      epics={epics}
                      showEpic
                      onCancel={() => { setAddingFor(null); setAddForm(null) }}
                      label="Add"
                      titlePlaceholder="Task title *"
                      assignees={assignees}
                      showCreator
                      currentUser={currentUser}
                      quickAdd
                      allowAddAnother
                      columns={columns}
                      categories={categories}
                      labels={labels}
                    />
                    {renderSubFormChildren(addForm.children || [], [])}
                    <button
                      className="kanban-add-subtask-btn"
                      onClick={() => setAddForm(f => ({ ...f, children: [...(f.children || []), { _lid: Date.now() + Math.random(), title: '', hours: '', priority: 'medium', children: [] }] }))}
                    >+ Add subtask</button>
                  </div>
                )}

                <div className="kanban-cards">
                  {colTasks.map(task => renderTaskCard(task, col))}

                  {colTasks.length === 0 && addingFor !== col.status && quickAddFor !== col.status && (
                    // While a card is in the air the empty column says it will take it.
                    <div className={`kanban-empty${isTaskDragOver ? ' kanban-empty--drop' : ''}`}>
                      {isTaskDragOver && dropOk(col.status) ? `Drop to move to ${col.label}` : hasKbFilters ? 'No matching stories' : 'No stories'}
                    </div>
                  )}

                  {/* Quick-add card composer */}
                  {quickAddFor === col.status ? (
                    <div className="kanban-quick-add">
                      <textarea
                        className="form-input"
                        placeholder="Story title — Enter to add, Esc to close"
                        aria-label={`New story title in ${col.label}`}
                        value={quickAddTitle}
                        autoFocus
                        rows={2}
                        onChange={e => setQuickAddTitle(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); quickAdd(col.status) }
                          if (e.key === 'Escape') { setQuickAddFor(null); setQuickAddTitle('') }
                        }}
                      />
                      {/* Selection survives each Add, so a run of cards in the same
                          discipline is one pick and N titles. */}
                      {labels.length > 0 && (
                        <div className="kanban-add-labels">
                          {labels.map(l => {
                            const on = quickAddLabels.includes(l.id)
                            return (
                              <button
                                key={l.id}
                                type="button"
                                className="kanban-label-chip kanban-label-chip--toggle"
                                style={{ background: on ? l.color : 'transparent', color: on ? '#fff' : l.color, borderColor: l.color }}
                                aria-pressed={on}
                                onClick={() => toggleQuickLabel(l.id)}
                              >{on ? '✓ ' : ''}{l.name}</button>
                            )
                          })}
                        </div>
                      )}
                      <div className="kanban-quick-add-actions">
                        <button type="button" className="btn-primary" onClick={() => quickAdd(col.status)} disabled={!quickAddTitle.trim()}>Add story</button>
                        <button type="button" className="btn-ghost" onClick={() => { setQuickAddFor(null); setQuickAddTitle('') }}>Cancel</button>
                      </div>
                    </div>
                  ) : canAddRootTask ? (
                    <button type="button" className="kanban-quick-add-btn" onClick={() => { setQuickAddFor(col.status); setQuickAddTitle('') }}>+ Add story</button>
                  ) : null}
                </div>
              </div>
            )
          })}

          {/* Add column */}
          {addingCol ? (
            <div className="kanban-column kanban-add-col-panel">
              <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <input
                  className="form-input"
                  placeholder="Column name *"
                  value={newColForm.label}
                  autoFocus
                  onChange={e => setNewColForm(p => ({ ...p, label: e.target.value }))}
                  onKeyDown={e => {
                    if (e.key === 'Enter') addColumn()
                    if (e.key === 'Escape') setAddingCol(false)
                  }}
                />
                <div className="kanban-col-color-picker">
                  {COL_COLORS.map(c => (
                    <button
                      key={c}
                      className={`kanban-col-color-swatch${newColForm.color === c ? ' active' : ''}`}
                      style={{ background: c }}
                      onClick={() => setNewColForm(p => ({ ...p, color: c }))}
                      title={c}
                    />
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="btn-ghost" style={{ flex: 1, fontSize: 12 }} onClick={() => setAddingCol(false)}>Cancel</button>
                  <button
                    className="btn-primary"
                    style={{ flex: 1, fontSize: 12 }}
                    onClick={addColumn}
                    disabled={!newColForm.label.trim()}
                  >Add column</button>
                </div>
              </div>
            </div>
          ) : canEditColumns ? (
            <button className="kanban-add-col-btn" onClick={() => setAddingCol(true)}>
              + Add column
            </button>
          ) : null}
        </div>
      </div>
      )}

      {showCatMgr && (
        <CategoryManager
          slug={slug}
          categories={savedCategories}
          tasks={tasks.filter(t => !t.archived)}
          currentUser={currentUser}
          onClose={() => setShowCatMgr(false)}
        />
      )}

      {cellPeek && renderCellPeek()}


      {/* Permissions (ACL) modal */}
      {showAclMgr && aclDraft && (
        <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowAclMgr(false) }}>
          <div className="kanban-modal" style={{ maxWidth: 440 }} role="dialog" aria-modal="true" aria-label="Task settings">
            <div className="kanban-modal-header">
              <span>Task Settings</span>
              <button type="button" className="kanban-modal-close" onClick={() => setShowAclMgr(false)} aria-label="Close">✕</button>
            </div>
            <div className="task-form">
              <div style={{ borderBottom: '1px solid var(--border)', paddingBottom: 12, marginBottom: 4 }}>
                <div className="task-assignees-label" style={{ marginBottom: 6 }}>Task ID prefix</div>
                <input
                  className="form-input"
                  placeholder="e.g. ENG, MED, CON, WAR"
                  value={aclDraft.taskPrefix}
                  maxLength={8}
                  onChange={e => setAclDraft(d => ({ ...d, taskPrefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))}
                  style={{ textTransform: 'uppercase' }}
                />
                <div className="task-assignees-label" style={{ margin: '12px 0 6px' }}>Start number</div>
                <input
                  className="form-input"
                  type="number"
                  min={1}
                  placeholder="1"
                  value={aclDraft.taskSeqStart}
                  onChange={e => setAclDraft(d => ({ ...d, taskSeqStart: e.target.value.replace(/[^0-9]/g, '') }))}
                />
                <p style={{ fontSize: 11, color: 'var(--muted)', margin: '6px 0 0' }}>
                  New tasks count up from the largest existing id, never below this number — e.g. <strong>{(aclDraft.taskPrefix || 'ENG')}-{aclDraft.taskSeqStart || '1'}</strong>. Only affects future tasks; existing ids never change.
                </p>
              </div>
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 4px' }}>
                Admins always have full control. These rules apply to members changing the status of tasks assigned to them.
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={aclDraft.assigneeCanChangeStatus}
                  onChange={e => setAclDraft(d => ({ ...d, assigneeCanChangeStatus: e.target.checked }))}
                />
                Allow assignees to change status
              </label>
              {aclDraft.assigneeCanChangeStatus && (
                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, marginTop: 4 }}>
                  <div className="task-assignees-label" style={{ marginBottom: 8 }}>Statuses assignees may set:</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {columns.map(c => (
                      <label key={c.status} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={aclDraft.assigneeStatuses.includes(c.status)}
                          onChange={() => toggleAclStatus(c.status)}
                        />
                        <span className="kanban-column-dot" style={{ background: c.color }} />
                        {c.label}
                      </label>
                    ))}
                  </div>
                  <p style={{ fontSize: 11, color: 'var(--muted)', margin: '8px 0 0' }}>
                    Unchecked statuses can only be set by an admin.
                  </p>
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
                <button className="btn-ghost" onClick={() => setShowAclMgr(false)}>Cancel</button>
                <SubmitButton className="btn-primary" onClick={saveAcl}>Save</SubmitButton>
              </div>
            </div>
          </div>
        </div>
      )}

      {subAddFor && (subAddFor === LOOSE_LANE || taskById[subAddFor]) && (() => {
        // No parent when the add came from the "No story" lane — that cell's whole
        // point is a task that belongs to no story.
        const parent = subAddFor === LOOSE_LANE ? null : taskById[subAddFor]
        return (
          <div
            className="kanban-modal-overlay"
            onClick={e => { if (e.target === e.currentTarget) closeSubAdd() }}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); closeSubAdd() } }}
          >
            <div className="kanban-modal" role="dialog" aria-modal="true" aria-label={subAddCell ? 'Add task' : 'Add sub-task'}>
              <div className="kanban-modal-header">
                <span>{subAddCell ? 'Add Task' : 'Add Sub-task'}</span>
                <button type="button" className="kanban-modal-close" onClick={closeSubAdd} aria-label="Close">✕</button>
              </div>
              <div className="kanban-sub-modal-body">
                <div className="kanban-sub-parent">
                  <span className="kanban-subtask-indent-arrow" aria-hidden="true">↳</span>
                  {/* A cell add already answered this, but the board-level add did
                      not — and either way the lane is the one field worth being
                      able to correct without closing the dialog. */}
                  {subAddCell ? (
                    <select
                      className="form-input swim-add-story"
                      value={subAddFor}
                      onChange={e => setSubAddFor(e.target.value)}
                      title="Which story this task belongs to"
                    >
                      {canAddRootTask && <option value={LOOSE_LANE}>No story</option>}
                      {boardTasks.filter(t => !t.parentId).map(r => (
                        <option key={r.id} value={r.id}>{r.title}</option>
                      ))}
                    </select>
                  ) : parent ? (
                    <>
                      under <strong>{parent.title}</strong>
                      {taskLabel(parent) && <span className="kanban-sub-parent-id">{taskLabel(parent)}</span>}
                    </>
                  ) : <em>no story</em>}
                </div>
                {/* Same form as the list's Add Task, down to the field order —
                    the only thing the board adds is the story picker above. */}
                <TaskForm
                  initial={subAddForm}
                  isSubtask={!!parent}
                  isNew
                  onSave={(form, opts) => addSubtask(parent, form, opts)}
                  onCancel={closeSubAdd}
                  label={parent ? 'Add Sub-task' : 'Add Task'}
                  titlePlaceholder="Task title *"
                  assignees={assignees}
                  showCreator
                  currentUser={currentUser}
                  allowAddAnother
                  columns={columns}
                  categories={categories}
                  inheritedCategory={parent ? (catOf(parent) || '') : ''}
                  labels={labels}
                  epics={epics}
                  showEpic={!parent}
                />
              </div>
            </div>
          </div>
        )
      })()}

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
          label={taskLabel(historyTask)}
          onClose={() => setHistoryTask(null)}
        />
      )}
    </div>
  )
}
