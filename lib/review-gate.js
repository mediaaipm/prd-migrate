// A story goes to QA Review only once its sub-tasks are finished (decided 2026-12-23):
// every task under it — any depth — must be Done or Obsolete (archived ones count as
// closed too). For everyone, leads and admins included. Shared by the task PUT routes
// (the authority), import, and the boards / card pickers (which show the message
// instead of sending a move the server would refuse).
const { isRetired } = require('./obsolete')

const REVIEW_STATUS = 'in-review'

const isFinished = t => t.status === 'done' || isRetired(t)

// Unfinished tasks anywhere under `storyId`, in list order.
function openSubtasks(storyId, tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const kids = new Map()
  for (const t of list) {
    if (!t || !t.parentId) continue
    if (!kids.has(t.parentId)) kids.set(t.parentId, [])
    kids.get(t.parentId).push(t)
  }
  const open = []
  const seen = new Set([storyId])
  const walk = id => {
    for (const c of kids.get(id) || []) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      if (!isFinished(c)) open.push(c)
      walk(c.id)
    }
  }
  walk(storyId)
  return open
}

// The move a picker / route must refuse: a story (root task) into QA Review while
// something under it is still open. Returns the open sub-tasks (empty = allowed).
function reviewBlockers(status, task, tasks) {
  if (status !== REVIEW_STATUS || !task || task.parentId) return []
  return openSubtasks(task.id, tasks)
}

function subtasksOpenMessage(open) {
  const n = open.length
  const names = open.slice(0, 3).map(t => `“${t.title || 'Untitled'}”`).join(', ')
  const more = n > 3 ? ` and ${n - 3} more` : ''
  return `Finish the sub-tasks first — ${n} still open (${names}${more}). A story goes to QA Review once every sub-task is Done or Obsolete.`
}

module.exports = { REVIEW_STATUS, openSubtasks, reviewBlockers, subtasksOpenMessage }
