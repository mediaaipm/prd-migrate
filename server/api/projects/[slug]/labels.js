const { TEAMS } = require('../../../../lib/task-teams')
const { requireProjectAccess } = require('../../../../lib/require-permission')
const { sendJsonConfig } = require('../../../../lib/etag')

// Teams — what a task's `labelIds` hold. Fixed for every project (lib/task-teams.js):
// read-only here; there is nothing to create, rename or delete.
export default async function handler(req, res) {
  const { slug } = req.query
  if (!await requireProjectAccess(slug, req, res)) return
  if (req.method === 'GET') return sendJsonConfig(res, TEAMS)
  if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
    return res.status(405).json({ error: `Teams are fixed: ${TEAMS.map(t => t.name).join(', ')}.` })
  }
  res.status(405).json({ error: 'Method not allowed' })
}
