const { requireSuperAdmin } = require('../../../lib/require-superadmin')
const { logAudit } = require('../../../lib/audit-log')
const { status, dryRun, convert, revert, allListKeys, parseKey, leftovers, deleteLeftovers, oldBackups, deleteOldBackups, attachments, deleteAttachments } = require('../../../lib/task-storage-admin')

// Task list storage format (lib/task-storage-admin.js) — Admin → Task storage.
// Super admin only.
//   GET                                        -> { lists: [{ key, slug, version, format, oldBytes, tasks }] }
//   POST { action: dry-run|convert|revert, key } or { action, slug } (every list of a project)
//                                              -> { results: [{ key, ok, tasks?, problems?, already? }] }
//   GET  ?cleanup=1                            -> { leftovers: { named, historyLogs }, oldBackups: [{ key, bytes }], attachments: { keys, bytes } }
//   POST { action: delete-leftovers | delete-old-backups | delete-attachments } -> what was deleted (recomputed server-side)
// Lists run one after another; a failure on one list never touches the others.
const ACTIONS = { 'dry-run': dryRun, convert, revert }

export default async function handler(req, res) {
  if (!requireSuperAdmin(req, res)) return
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'GET' && req.query.cleanup) return res.status(200).json({ leftovers: await leftovers(), oldBackups: await oldBackups(), attachments: await attachments() })
  if (req.method === 'GET') return res.status(200).json({ lists: await status() })
  if (req.method !== 'POST') return res.status(405).end()

  const { action, key, slug } = req.body || {}
  if (action === 'delete-attachments') {
    const out = await deleteAttachments()
    await logAudit(req, 'task_storage_delete_attachments', 'admin', out)
    return res.status(200).json(out)
  }
  if (action === 'delete-leftovers' || action === 'delete-old-backups') {
    const out = action === 'delete-leftovers' ? await deleteLeftovers() : await deleteOldBackups()
    await logAudit(req, `task_storage_${action.replace(/-/g, '_')}`, 'admin', {
      deleted: Array.isArray(out.deleted) ? out.deleted.length : out.deleted,
      ...(out.named ? { named: out.named } : {}), ...(out.historyLogs != null ? { historyLogs: out.historyLogs } : {}),
    })
    return res.status(200).json(out)
  }
  const run = ACTIONS[action]
  if (!run) return res.status(400).json({ error: 'action must be dry-run, convert or revert' })
  let keys
  if (typeof key === 'string' && key.startsWith('tasks:')) {
    // Only a list that exists (a project version or its root list) — never a typo.
    let known = []
    try { known = await allListKeys(parseKey(key).slug) } catch {}
    if (!known.includes(key)) return res.status(400).json({ error: 'No such task list.' })
    keys = [key]
  }
  else if (typeof slug === 'string' && /^[a-z0-9-]+$/.test(slug)) {
    if (!(await allListKeys()).some(k => k.startsWith(`tasks:${slug}:`))) return res.status(400).json({ error: 'No such project.' })
    keys = await allListKeys(slug)
  }
  else return res.status(400).json({ error: 'key or slug required' })

  const results = []
  for (const k of keys) {
    try { results.push(await run(k)) }
    catch (e) { results.push({ key: k, ok: false, problems: [e.code === 'TASK_LOCK' ? 'the list is busy — run it again' : String(e.message || e)] }) }
  }
  if (action !== 'dry-run') await logAudit(req, `task_storage_${action}`, 'admin', { keys, ok: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length })
  return res.status(200).json({ results })
}
