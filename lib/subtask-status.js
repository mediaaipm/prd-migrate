// Sub-tasks have four states; only stories (root tasks) travel the board's columns.
//
//   Not started (todo) → In progress (in-progress) → In review (in-review) → Done (done)
//
// "In review" on a sub-task is the dev saying "built, waiting on a check" — it gets
// no verdict and notifies no one (only a story does); the QA board lists it read-only
// under Sub-tasks (qaQueue().subtasks).
//
// A sub-task is shown under its story, never dragged on its own. Its status is set
// from that row (or its card), and a story moved to Done closes the open ones
// (lib/task-cascade.js).
//
// Sub-tasks saved before this rule may hold any column status (backlog, in-review,
// blocked…). Those are never rewritten on read; `subtaskStatus()` says which of the
// four they count as, and only a NEW status written to a sub-task has to be one of
// the four (lib/task-store.js).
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

// Which of the four a stored status counts as (old QA columns count as In review).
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
// status, not the one of four it counts as — an old sub-task parked in QA Review or
// Blocked must not read "In progress". The four states keep their sub-task labels;
// anything else takes the project's column label. `tone` picks the chip colour.
function subtaskStatusDisplay(status, columns) {
  if (isSubtaskStatus(status) || !status) {
    const s = status || 'todo'
    return { label: subtaskStatusLabel(s), tone: s === 'done' ? 'done' : s === 'todo' || s === 'obsolete' ? 'todo' : s === 'in-review' ? 'review' : 'doing' }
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
// four states for a sub-task — plus, for an old sub-task still holding a column status,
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

// The four states as board columns, borrowing each one's colour from the project's
// column of the same status when there is one.
function subtaskColumns(columns) {
  const FALLBACK = { todo: '#3b82f6', 'in-progress': '#f59e0b', 'in-review': '#8b5cf6', done: '#22c55e', obsolete: '#64748b' }
  return SUBTASK_STATUSES.map(s => {
    const col = (columns || []).find(c => c.status === s.status)
    return { status: s.status, label: s.label, color: col?.color || FALLBACK[s.status] }
  })
}

module.exports = { SUBTASK_STATUSES, isSubtaskStatus, subtaskStatus, subtaskStatusLabel, subtaskStatusDisplay, statusOptions, subtaskColumns }
