const { requireSuperAdmin } = require('../../../lib/require-superadmin')
const { getProjectGrants, setProjectGrant } = require('../../../lib/project-grants')
const { logAudit } = require('../../../lib/audit-log')

// Per-person extra rights in one project (lib/project-grants.js). Super admin only —
// same gate as the role policies on the same page (Settings → Roles).
//   GET  ?slug=foo                       -> { grants: { name: [perm] } }
//   PUT  ?slug=foo { name, permissions }  -> replaces that person's grant ([] removes)
export default async function handler(req, res) {
  if (!requireSuperAdmin(req, res)) return
  const slug = String(req.query.slug || '').trim()
  if (!slug) return res.status(400).json({ error: 'slug required' })
  if (req.method === 'GET') return res.status(200).json({ grants: await getProjectGrants(slug) })
  if (req.method === 'PUT') {
    const { name, permissions } = req.body || {}
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name required' })
    if (!Array.isArray(permissions)) return res.status(400).json({ error: 'permissions array required' })
    const grants = await setProjectGrant(slug, name.trim(), permissions)
    await logAudit(req, 'update_project_grant', 'policy', { scope: slug, name: name.trim(), permissions: grants[name.trim()] || [] })
    return res.status(200).json({ grants })
  }
  res.status(405).end()
}
