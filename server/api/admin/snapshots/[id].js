const { requirePermission } = require('../../../../lib/require-permission')
const { getSnapshot, getSnapshotSummary, deleteSnapshot } = require('../../../../lib/snapshot-store')
const { logAudit } = require('../../../../lib/audit-log')

export default async function handler(req, res) {
  if (!await requirePermission('snapshot:manage')(req, res)) return

  const { id, full } = req.query

  if (req.method === 'GET') {
    // Summary by default, from the summary hash (lib/snapshot-store.js) — the full
    // payload embeds every task and is only needed for an actual restore/export.
    const snapshot = full === '1' ? await getSnapshot(id) : await getSnapshotSummary(id)
    if (!snapshot) return res.status(404).json({ error: 'Snapshot not found' })
    return res.json(snapshot)
  }

  if (req.method === 'DELETE') {
    await deleteSnapshot(id)
    await logAudit(req, 'delete_snapshot', 'snapshot', { id })
    return res.json({ deleted: true })
  }

  res.status(405).end()
}
