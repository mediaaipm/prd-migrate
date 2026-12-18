// What a sprint counts as complete — shared by the server and the browser.
//
// Done, or a story handed to QA (QA Review and any other QA review column — never
// Rework, which is QA sending it back). A story in review counts with its whole subtree,
// the way a Done story closes its sub-tasks: the dev side is finished, what is left is
// QA's. When QA sends it back to Rework it drops out again on its own.
//
// Used by sprint progress (lib/sprints.js sprintProgress), closing a sprint (counts and
// carry-over — an in-review story is NOT carried; lib/sprint-store.js), the metrics
// (lib/sprint-metrics.js isDone / completionDate, via sprintTasks) and Insights' current
// sprint card. Closed sprints keep what they were frozen with (`frozen.doneTaskIds`).
const { isQaStatus } = require('./roles')

function inQaReview(t) {
  const s = t && t.status
  return !!s && s !== 'need-rework' && isQaStatus(s) && !(t.qa && t.qa.state === 'rework')
}

// tasks: a sprint's tasks (stories + their subtrees). Returns the same list, with
// `sprintDone: true` and `sprintDoneAt` (when it was handed to QA) on every story in QA
// review and every open task under it. Statuses are left as they are.
function markSprintComplete(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const byId = new Map(list.map(t => [t.id, t]))
  const review = new Map() // story id → handed-to-QA time
  for (const t of list) {
    if (!t.parentId && t.status !== 'done' && inQaReview(t)) review.set(t.id, (t.qa && t.qa.submittedAt) || t.updatedAt || null)
  }
  if (!review.size) return list
  const rootOf = t => {
    let x = t
    for (let i = 0; x && x.parentId && i < 50; i++) x = byId.get(x.parentId)
    return x
  }
  return list.map(t => {
    if (t.status === 'done' || t.status === 'obsolete' || t.archived) return t
    const root = t.parentId ? rootOf(t) : t
    if (!root || root.parentId || !review.has(root.id)) return t
    return { ...t, sprintDone: true, sprintDoneAt: review.get(root.id) }
  })
}

// On a task from markSprintComplete (or a plain one: Done only).
function sprintComplete(t) {
  return !!t && (t.status === 'done' || t.sprintDone === true)
}

module.exports = { inQaReview, markSprintComplete, sprintComplete }
