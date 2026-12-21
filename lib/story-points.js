// Story points use the Fibonacci scale. The gaps grow with size on purpose: past a few
// points nobody can tell a 6 from a 7, only "about 5" from "about 8". Anything bigger
// than the top value is a story to split, not to estimate.
//
// Blank means unestimated (counts as 1 in velocity — see lib/sprints.js pointsOf).
// Estimates saved before the scale existed are kept as they are until someone changes
// them; only a NEW value has to be on the scale (lib/task-store.js updateTask).
const FIBONACCI_POINTS = [1, 2, 3, 5, 8, 13]

function isFibonacciPoints(v) {
  return FIBONACCI_POINTS.includes(Number(v))
}

// The nearest scale value at or above `v` — for creates and imports, where there is
// no earlier estimate to preserve. null stays null (unestimated).
function snapToFibonacci(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  return FIBONACCI_POINTS.find(p => p >= n) ?? FIBONACCI_POINTS[FIBONACCI_POINTS.length - 1]
}

// A story has to be estimated before it leaves To do: nobody (leads included) can move
// a story with no points into ANY status past To do — In Progress, Blocked, QA Review,
// Rework, Done, custom columns. Only Backlog / To Do / Up Next (not started) and
// Obsolete (closed as not needed) are open to an unestimated story. Sub-tasks carry no
// such rule. Shared by the task POST / PUT routes (400; PUT also refuses clearing the
// points of a started story and promoting an unestimated started sub-task to a story),
// the tree move PATCH, the QA Pass verdict, import (an unestimated started story comes
// in as To Do), and every client that changes status (boards, list rows, the task
// card, My tasks board, the edit form), which show POINTS_NEEDED instead of sending.
// task: the story as it will be after the change ({ parentId, points }).
const POINTS_FREE_STATUSES = new Set(['', 'backlog', 'todo', 'up-next', 'obsolete'])
const POINTS_NEEDED = 'Add story points to this story first — a story needs an estimate before it moves past To do.'
const POINTS_KEEP = 'This story has started — it must keep its story points.'
function hasPoints(task) {
  const p = task && task.points
  return p !== null && p !== undefined && p !== '' && Number.isFinite(Number(p)) && Number(p) > 0
}
function needsPoints(status, task) {
  return !POINTS_FREE_STATUSES.has(String(status || '')) && !!task && !task.parentId && !hasPoints(task)
}

module.exports = { FIBONACCI_POINTS, isFibonacciPoints, snapToFibonacci, needsPoints, hasPoints, POINTS_NEEDED, POINTS_KEEP, POINTS_FREE_STATUSES }
