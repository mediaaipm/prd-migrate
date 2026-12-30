// Sub-tasks have four working states (+ Obsolete); only stories (root tasks) travel
// the board's columns.
//
//   Not started (todo) → In progress (in-progress) → In review (in-review) → Done (done)
//
// In review on a sub-task (back since 2026-12-30) is a teammate's check, not QA: it gets
// no verdict (the QA board only lists it, view only), notifies nobody in QA and leaves
// `task.qa` alone — QA reviews the story. It still counts as open, so its story can't go
// to QA Review yet (lib/review-gate.js). Old sub-tasks parked in another QA column count
// as In review.
//
// A sub-task is shown under its story, never dragged on its own. Its status is set
// from that row (or its card), and a story moved to Done closes the open ones
// (lib/task-cascade.js).
//
// Sub-tasks saved before this rule may hold any column status (backlog, need-rework,
// blocked…). Those are never rewritten on read; `subtaskStatus()` says which
// state they count as, and only a NEW status written to a sub-task has to be one of
// SUBTASK_STATUSES (lib/task-store.js).
const SUBTASK_STATUSES = [
  { status: 'todo', label: 'Not started' },
  { status: 'in-progress', label: 'In progress' },
  { status: 'in-review', label: 'In review' },
  { status: 'done', label: 'Done' },
  // Not needed after all — closed, never counted (lib/obsolete.js).
  { status: 'obsolete', label: 'Obsolete' },
]
const REVIEW_LIKE = new Set(['in-review', 'review', 'qa-ready', 'qa-prod'])
const SUBTASK_STATUS_SET = new Set(SUBTASK_STATUSES.map(s => s.status))

function isSubtaskStatus(s) {
  return SUBTASK_STATUS_SET.has(s)
}

// Which state a stored status counts as (old QA columns = In review).
function subtaskStatus(s) {
  if (s === 'done') return 'done'
  if (s === 'obsolete') return 'obsolete'
  if (!s || s === 'todo' || s === 'backlog') return 'todo'
  if (REVIEW_LIKE.has(s)) return 'in-review'
  return 'in-progress'
}

function subtaskStatusLabel(s) {
  return SUBTASK_STATUSES.find(x => x.status === subtaskStatus(s)).label
}

// How to SHOW a sub-task's status in a read-only list (QA card, task card): its real
// status, not the state it counts as — an old sub-task parked in Rework or
// Blocked must not read "In progress". The sub-task states keep their sub-task labels;
// anything else takes the project's column label. `tone` picks the chip colour.
function subtaskStatusDisplay(status, columns) {
  if (isSubtaskStatus(status) || !status) {
    const s = status || 'todo'
    return { label: subtaskStatusLabel(s), tone: s === 'done' ? 'done' : s === 'in-review' ? 'review' : s === 'todo' || s === 'obsolete' ? 'todo' : 'doing' }
  }
  const col = (columns || []).find(c => c.status === status)
  const label = col?.label || status.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase())
  const tone = REVIEW_LIKE.has(status) ? 'review'
    : status === 'blocked' ? 'blocked'
      : status === 'need-rework' ? 'rework'
        : status === 'backlog' || status === 'up-next' ? 'todo'
          : 'doing'
  return { label, tone }
}

// The status choices for a task's status picker: every board column for a story, the
// sub-task states for a sub-task — plus, for an old sub-task still holding a column status,
// that status (marked) so opening and saving the card does not change it.
// `hide(status)` = true for a status this user can't set (statusBlockedFor in
// lib/roles.js, or a board's own allowed-check) — left out of the picker, not greyed
// out. The task's current status is always kept so the picker shows it.
function statusOptions(columns, task, hide) {
  const keep = o => !hide || o.status === task?.status || !hide(o.status, task)
  if (!task || !task.parentId) return (columns || []).map(c => ({ status: c.status, label: c.label })).filter(keep)
  const out = SUBTASK_STATUSES.filter(keep)
  if (task.status && !isSubtaskStatus(task.status)) {
    const col = (columns || []).find(c => c.status === task.status)
    out.unshift({ status: task.status, label: `${col ? col.label : task.status} (old)` })
  }
  return out
}

// The label for either kind of task: a sub-task's state name ("In review", never the QA
// column's "QA Review"), or the story's column label.
function taskStatusLabel(status, isSubtask, columns) {
  if (isSubtask) return subtaskStatusDisplay(status, columns).label
  return (columns || []).find(c => c.status === (status || 'todo'))?.label
    || String(status || 'todo').replace(/(^|-)([a-z])/g, (_, s, c) => (s ? ' ' : '') + c.toUpperCase())
}

// The sub-task states as board columns, borrowing each one's colour from the project's
// column of the same status when there is one.
function subtaskColumns(columns) {
  const FALLBACK = { todo: '#3b82f6', 'in-progress': '#f59e0b', 'in-review': '#8b5cf6', done: '#22c55e', obsolete: '#64748b' }
  return SUBTASK_STATUSES.map(s => {
    const col = (columns || []).find(c => c.status === s.status)
    return { status: s.status, label: s.label, color: col?.color || FALLBACK[s.status] }
  })
}

module.exports = { SUBTASK_STATUSES, isSubtaskStatus, subtaskStatus, subtaskStatusLabel, subtaskStatusDisplay, statusOptions, subtaskColumns, taskStatusLabel }
