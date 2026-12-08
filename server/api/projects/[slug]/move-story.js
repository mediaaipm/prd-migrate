const { requireProjectAccess, requirePermission } = require('../../../../lib/require-permission')
const { getSessionUser } = require('../../../../lib/session')
const { isLeadUser } = require('../../../../lib/roles')
const { logAudit, getAuditUser } = require('../../../../lib/audit-log')
const { recordTaskHistory } = require('../../../../lib/task-history-store')
const { moveStoryToVersion } = require('../../../../lib/task-move-version')

// POST { taskId, fromVersion, toVersion } — move a story and its sub-tasks to another
// version's task list (null / '' = no version). task:update, and only someone who may
// add a story (a lead): landing in the other list makes it a new story there.
export default async function handler(req, res) {
  const { slug } = req.query
  if (!await requireProjectAccess(slug, req, res)) return
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  if (!await requirePermission('task:update', slug)(req, res)) return
  if (!isLeadUser(getSessionUser(req) || {})) return res.status(403).json({ error: 'Only a team lead, manager or admin can move a story to another version.' })

  const { taskId, fromVersion, toVersion } = req.body || {}
  if (typeof taskId !== 'string' || !taskId) return res.status(400).json({ error: 'taskId required' })
  const norm = v => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const from = norm(fromVersion)
  const to = norm(toVersion)

  try {
    const { story, count } = await moveStoryToVersion(slug, from, to, taskId)
    const actor = getAuditUser(req)
    await recordTaskHistory(slug, to, taskId, {
      action: 'updated',
      actor: actor ? { name: actor.name, username: actor.username } : null,
      changes: [{ field: 'version', label: 'Version', from: from || 'No version', to: to || 'No version' }],
    })
    await logAudit(req, 'move_story_version', 'task', { slug, taskId, from, to, count })
    return res.status(200).json({ ok: true, version: to, count, task: { id: story.id, seq: story.seq, title: story.title } })
  } catch (e) {
    if (e && e.code === 'MOVE_VERSION') return res.status(e.status).json({ error: e.message })
    if (e && e.code === 'TASK_LOCK') return res.status(503).json({ error: e.message })
    if (e && e.code === 'TASK_LIST_SIZE') return res.status(507).json({ error: e.message })
    throw e
  }
}
