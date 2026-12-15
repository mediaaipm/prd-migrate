const { requirePermission, requireProjectAccess } = require('../../../../lib/require-permission')
const { searchTasks, SearchError } = require('../../../../lib/task-search')
const { sendJsonCached } = require('../../../../lib/etag')
const { getSessionUser } = require('../../../../lib/session')

// GET /api/projects/{slug}/task-search — filtered, sorted, paged task rows
// (lib/task-search.js). Only the matching page is returned, never the whole list.
//   q          words that must all appear in the key or title
//   status     csv of statuses          open=1   skip done + obsolete
//   phase      progress|todo|review|done|open (lib/task-phase.js)
//   kind       story|subtask            parent   a story's key/id → its sub-tasks
//   assignee   me | all | a name — omitted = the role default (own / team / everyone)
//   epic, version (name | latest), ids (csv), ref (one task by key/id)
//   sort       order|updated|created|due|priority      limit (≤200), cursor
// → { scope, total, othersMatching?, items: [row], nextCursor }
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })
  const { slug } = req.query
  if (!await requireProjectAccess(slug, req, res)) return
  if (!await requirePermission('task:view', slug)(req, res)) return
  const user = getSessionUser(req)
  try {
    return sendJsonCached(req, res, await searchTasks(slug, user, req.query))
  } catch (e) {
    if (e instanceof SearchError) return res.status(e.status).json({ error: e.message })
    throw e
  }
}
