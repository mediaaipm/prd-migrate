// A task's relatives, slim — for the in-place task card (components/TaskPeekModal.js),
// so opening a card is one request instead of the task plus its whole task list.
//
//   ancestors — parent first, up to the story (the QA "sent back" note on a sub-task is
//               its story's; lib/qa-note.js walks this chain)
//   children  — direct, non-archived sub-tasks
//   hours     — total hours of every task under it (lib/subtask-hours.js)
//
// GET /api/projects/{slug}[/versions/{v}]/tasks/{id}?family=1 → { ...task, family }
const { loadTasks } = require('./task-store')
const { normalizeHours, sumHours } = require('./subtask-hours')

function names(list) {
  return (Array.isArray(list) ? list : []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)
}

function slim(t) {
  return {
    id: t.id, title: t.title, status: t.status, parentId: t.parentId || null,
    seq: t.seq ?? null, number: t.number || '', assignees: names(t.assignees), category: t.category || null,
    hours: normalizeHours(t.hours),
    qa: t.qa ? { state: t.qa.state || null, note: t.qa.note || null, by: t.qa.by || null, at: t.qa.at || null, rounds: t.qa.rounds || 0 } : null,
  }
}

async function getTaskWithFamily(slug, version, taskId) {
  const tasks = await loadTasks(slug, version)
  const byId = new Map(tasks.map(t => [t.id, t]))
  const task = byId.get(taskId)
  if (!task) return null
  const ancestors = []
  for (let cur = task, i = 0; cur.parentId && byId.has(cur.parentId) && i < 50; i++) {
    cur = byId.get(cur.parentId)
    ancestors.push(slim(cur))
  }
  const children = tasks.filter(t => t.parentId === taskId && !t.archived).map(slim)
  const under = []
  const seen = new Set([taskId])
  for (let grew = true; grew;) {
    grew = false
    for (const t of tasks) if (t.parentId && seen.has(t.parentId) && !seen.has(t.id)) { seen.add(t.id); under.push(t); grew = true }
  }
  return { task, family: { ancestors, children, hours: sumHours(under) } }
}

module.exports = { getTaskWithFamily }
