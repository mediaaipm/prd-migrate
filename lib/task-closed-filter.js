// Old closed work, left out of the Tasks page by default (board, list, calendar).
// A story (root task) that is Done or Obsolete and was closed more than CLOSED_DAYS
// ago is dropped together with its whole subtree; everything else — open work, recent
// closes, closed sub-tasks under an open story — stays. Numbers are computed before
// this runs (server side), so hiding never renumbers anything.
//
// Server: the task-list GET routes with ?closedDays=N (header X-Hidden-Closed = count).
// Client: the same rule over a full array a write sent back (PATCH reorders return the
// whole renumbered list), so a drag never brings hidden stories back.
const CLOSED_DAYS = 30
const CLOSED = new Set(['done', 'obsolete'])

function closedAt(t) {
  return Date.parse(t.completedAt || t.qa?.at || t.updatedAt || t.createdAt || 0) || 0
}

function hideOldClosed(tasks, days = CLOSED_DAYS, now = Date.now()) {
  if (!Array.isArray(tasks) || !(days > 0)) return { tasks: tasks || [], hidden: 0 }
  const cutoff = now - days * 86400000
  const drop = new Set()
  for (const t of tasks) if (t && !t.parentId && CLOSED.has(t.status) && closedAt(t) < cutoff) drop.add(t.id)
  if (!drop.size) return { tasks, hidden: 0 }
  // Pull in every descendant of a dropped story (any depth).
  let grew = true
  while (grew) {
    grew = false
    for (const t of tasks) if (t && t.parentId && drop.has(t.parentId) && !drop.has(t.id)) { drop.add(t.id); grew = true }
  }
  const kept = tasks.filter(t => !t || !drop.has(t.id))
  const hiddenStories = tasks.filter(t => t && !t.parentId && drop.has(t.id)).length
  return { tasks: kept, hidden: hiddenStories }
}

module.exports = { hideOldClosed, CLOSED_DAYS }
