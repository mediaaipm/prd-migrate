// Every sub-task carries `hours` — how long the work is expected to take (decided
// 2026-12-28). Mandatory for everyone, leads and admins included:
//
//   create      a sub-task without hours is refused
//   move        an old sub-task without hours can't start or finish until they are set
//               (Not started and Obsolete stay open)
//   clear       hours can be changed, never removed
//   parent Done moving a task to Done closes its open sub-tasks (lib/task-cascade.js), so
//               it is refused while one of those has no hours — same for the QA Pass
//
// Stories carry no hours of their own; theirs is the sum of their sub-tasks. Shared by the
// task routes (the authority), the QA verdict, import, and every client that adds or moves
// a sub-task (which asks for the hours instead of sending a move the server would refuse).
const { openSubtasks } = require('./review-gate')

const MAX_HOURS = 200
const HOURS_FREE_STATUSES = new Set(['', 'backlog', 'todo', 'up-next', 'obsolete'])
const HOURS_REQUIRED = 'Add hours — every sub-task needs them.'
const HOURS_NEEDED = 'Add hours to this sub-task first — it needs them before it can start or finish.'
const HOURS_KEEP = 'A sub-task must keep its hours — change them, don’t remove them.'
const HOURS_INVALID = `Hours must be a number above 0, up to ${MAX_HOURS} (0.5 = 30 minutes).`

const isBlank = v => v === null || v === undefined || String(v).trim() === ''

// A usable value (number or typed text) → hours to two decimals; anything else → null.
function normalizeHours(v) {
  if (isBlank(v) || (typeof v !== 'number' && typeof v !== 'string')) return null
  const n = Math.round(Number(v) * 100) / 100
  return Number.isFinite(n) && n > 0 && n <= MAX_HOURS ? n : null
}

// What is wrong with a value someone entered ('' = fine). Hours are required here.
function hoursProblem(v) {
  if (isBlank(v)) return HOURS_REQUIRED
  return normalizeHours(v) === null ? HOURS_INVALID : ''
}

const hasHours = t => normalizeHours(t && t.hours) !== null

// task: the sub-task as it will be after the change ({ parentId, hours }).
function needsHours(status, task) {
  return !HOURS_FREE_STATUSES.has(String(status || '')) && !!task && !!task.parentId && !hasHours(task)
}

// Open sub-tasks without hours that moving `task` to Done would close.
function hoursBlockers(status, task, tasks) {
  if (status !== 'done' || !task) return []
  return openSubtasks(task.id, tasks).filter(t => !hasHours(t))
}

function hoursMissingMessage(list) {
  const n = list.length
  const names = list.slice(0, 3).map(t => `“${t.title || 'Untitled'}”`).join(', ')
  const more = n > 3 ? ` and ${n - 3} more` : ''
  return `Moving this to Done would close ${n} sub-task${n === 1 ? '' : 's'} without hours (${names}${more}). Add their hours first, or mark them Obsolete.`
}

// Judge a task PUT. Normalises `updates.hours` in place (dropped on a story) and returns
// the refusal message, or null. `load` fetches the task's list — only when it is needed.
async function hoursRefusal(updates, before, load) {
  const parentId = 'parentId' in updates ? updates.parentId : before.parentId
  if ('hours' in updates) {
    if (!parentId) delete updates.hours
    else if (isBlank(updates.hours)) {
      if (hasHours(before)) return HOURS_KEEP
      updates.hours = null
    } else {
      const bad = hoursProblem(updates.hours)
      if (bad) return bad
      updates.hours = normalizeHours(updates.hours)
    }
  }
  const status = 'status' in updates ? updates.status : before.status
  const statusChanged = 'status' in updates && updates.status !== before.status
  const becameSubtask = !!parentId && !before.parentId
  const hours = 'hours' in updates ? updates.hours : before.hours
  if ((statusChanged || becameSubtask) && needsHours(status, { parentId, hours })) return HOURS_NEEDED
  if (statusChanged && status === 'done') {
    const missing = hoursBlockers('done', before, await load())
    if (missing.length) return hoursMissingMessage(missing)
  }
  return null
}

// Browser only: ask for the hours of a sub-task someone is starting or finishing.
// Returns the number, or null when they cancel.
function askHours(task) {
  let hint = ''
  for (;;) {
    const typed = window.prompt(`${hint}How many hours does “${task.title}” take? (0.5 = 30 minutes)`, '')
    if (typed === null) return null
    const problem = hoursProblem(typed)
    if (!problem) return normalizeHours(typed)
    hint = `${problem}\n\n`
  }
}

// Total for a list of sub-tasks; obsolete and archived ones don't count.
function sumHours(tasks) {
  const total = (tasks || []).reduce((n, t) => (t.archived || t.status === 'obsolete' ? n : n + (normalizeHours(t.hours) || 0)), 0)
  return Math.round(total * 100) / 100
}

module.exports = { MAX_HOURS, HOURS_REQUIRED, HOURS_NEEDED, HOURS_KEEP, HOURS_INVALID, normalizeHours, hoursProblem, hasHours, needsHours, hoursBlockers, hoursMissingMessage, hoursRefusal, askHours, sumHours }
