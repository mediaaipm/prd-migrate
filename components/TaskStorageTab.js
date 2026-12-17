import { useState, useEffect } from 'react'
import { apiFetch } from '../lib/api-fetch'
import MoreMenu from './MoreMenu'

// Admin → Task storage (super admin): moves task lists to per-task storage
// (lib/task-storage-admin.js, API server/api/admin/task-storage.js) and back.
// Convert = write the new format, read it back, compare with the old list; a mismatch
// is undone automatically. The old list stays untouched as a backup.
const FORMAT_LABEL = { hash: 'Per task', string: 'Old (one value)', empty: 'Empty' }
const mb = b => (b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`)

export default function TaskStorageTab() {
  const [lists, setLists] = useState(null)
  const [busy, setBusy] = useState('')
  const [log, setLog] = useState([])
  const [error, setError] = useState('')

  async function load() {
    setError('')
    const res = await apiFetch('/api/admin/task-storage')
    if (!res.ok) { setError('Could not load task storage.'); return }
    setLists((await res.json()).lists)
  }
  useEffect(() => { load() }, [])

  async function run(action, target, label) {
    if (action === 'convert' && !confirm(`Convert ${label} to per-task storage? It is checked after writing and undone if anything differs.`)) return
    if (action === 'revert' && !confirm(`Move ${label} back to the old format?`)) return
    setBusy(`${action}:${target.key || target.slug}`)
    try {
      const res = await apiFetch('/api/admin/task-storage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...target }),
      })
      const d = await res.json().catch(() => ({}))
      const at = new Date().toLocaleTimeString()
      if (!res.ok) setLog(l => [{ at, action, key: label, ok: false, text: d.error || 'Failed' }, ...l])
      else setLog(l => [...(d.results || []).map(r => ({
        at, action, key: r.key, ok: r.ok,
        text: r.ok
          ? (r.already ? 'nothing to do' : `${r.tasks ?? 0} tasks${r.bytes ? ` · ${mb(r.bytes)}` : ''}${action === 'dry-run' ? ' · ready' : ' · done'}`)
          : (r.problems || []).join('; '),
      })), ...l])
    } finally {
      setBusy('')
      load()
    }
  }

  const projects = lists ? [...new Set(lists.map(l => l.slug))] : []

  return (
    <>
    <section className="section-card">
      <div className="section-card-header">
        <span>Task storage</span>
        {lists && <span className="badge">{lists.filter(l => l.format === 'hash').length}/{lists.length} per task</span>}
      </div>
      <p className="ts-intro">
        Per-task storage saves only the tasks that changed instead of the whole list, which cuts database bandwidth.
        Try <em>Dry run</em> first. <em>Convert</em> writes the new format, reads it back and compares it with the old list — any difference is undone automatically. The old list is kept as a backup.
      </p>
      {error && <p className="ts-error">{error}</p>}
      {!lists ? <p className="ts-intro">Loading…</p> : (
        <div className="sa-table-scroll ts-table">
          <table className="sa-table">
            <thead><tr><th>Project</th><th>Version</th><th>Format</th><th className="sa-table-num">Old size</th><th className="sa-table-num">Tasks</th><th /></tr></thead>
            <tbody>
              {lists.map(l => {
                const label = `${l.slug} ${l.version}`
                const isBusy = busy.endsWith(`:${l.key}`) || busy.endsWith(`:${l.slug}`)
                return (
                  <tr key={l.key}>
                    <td>{l.slug}</td>
                    <td>{l.version}</td>
                    <td><span className={`ts-chip ts-chip--${l.format}`}>{FORMAT_LABEL[l.format]}</span></td>
                    <td className="sa-table-num">{l.oldBytes ? mb(l.oldBytes) : '—'}</td>
                    <td className="sa-table-num">{l.tasks ?? '—'}</td>
                    <td className="ts-actions">
                      {l.format !== 'hash' && (
                        <button type="button" className="btn-ghost ts-btn" disabled={!!busy} onClick={() => run('convert', { key: l.key }, label)}>
                          {isBusy ? 'Working…' : 'Convert'}
                        </button>
                      )}
                      <MoreMenu items={[
                        { label: 'Dry run', onClick: () => run('dry-run', { key: l.key }, label), hidden: l.format === 'hash' || !!busy },
                        { label: 'Move back to old format', onClick: () => run('revert', { key: l.key }, label), hidden: l.format !== 'hash' || !!busy, danger: true },
                      ]} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {projects.length > 0 && (
        <div className="ts-bulk">
          <span>Whole project:</span>
          {projects.map(s => (
            <span key={s} className="ts-bulk-item">
              <strong>{s}</strong>
              <button type="button" className="btn-ghost ts-btn" disabled={!!busy} onClick={() => run('dry-run', { slug: s }, s)}>Dry run</button>
              <button type="button" className="btn-ghost ts-btn" disabled={!!busy} onClick={() => run('convert', { slug: s }, `every list of ${s}`)}>Convert all</button>
            </span>
          ))}
        </div>
      )}
      {log.length > 0 && (
        <ul className="ts-log">
          {log.map((r, i) => (
            <li key={i} className={r.ok ? '' : 'ts-log--bad'}>
              <span className="ts-log-at">{r.at}</span> {r.action} <code>{r.key}</code> — {r.text}
            </li>
          ))}
        </ul>
      )}
    </section>
    <CleanupCard />
    </>
  )
}

// Database cleanup — checked on demand (it scans key names), deleted on the server from
// a fresh check, never from this list.
function CleanupCard() {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')

  async function check() {
    setBusy('check'); setMsg('')
    try {
      const res = await apiFetch('/api/admin/task-storage?cleanup=1')
      if (!res.ok) { setMsg('Could not check the database.'); return }
      setData(await res.json())
    } finally { setBusy('') }
  }

  async function remove(action, question) {
    if (!confirm(question)) return
    setBusy(action); setMsg('')
    try {
      const res = await apiFetch('/api/admin/task-storage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) setMsg(d.error || 'Failed')
      else setMsg(action === 'delete-leftovers'
        ? `Deleted ${d.deleted} keys (${(d.named || []).length} unused, ${d.historyLogs || 0} activity logs of deleted tasks).`
        : action === 'delete-attachments'
          ? `Deleted ${d.deleted} image keys (${mb(d.bytes || 0)}); cleared attachments on ${d.tasks} tasks in ${d.lists} lists and ${d.snapshots} snapshots.`
          : `Deleted the old copy of ${(d.deleted || []).length} lists.`)
    } finally { setBusy(''); check() }
  }

  const lo = data?.leftovers
  const ob = data?.oldBackups || []
  const obBytes = ob.reduce((n, r) => n + r.bytes, 0)
  const att = data?.attachments || { keys: 0, bytes: 0 }
  return (
    <section className="section-card">
      <div className="section-card-header">
        <span>Database cleanup</span>
        <button type="button" className="btn-ghost ts-btn" disabled={!!busy} onClick={check}>{busy === 'check' ? 'Checking…' : data ? 'Check again' : 'Check'}</button>
      </div>
      {!data ? <p className="ts-intro">Finds keys the app no longer reads. Nothing is deleted until you confirm.</p> : (
        <div className="ts-clean">
          <div className="ts-clean-row">
            <div>
              <strong>Unused keys</strong>
              <p className="ts-intro ts-flush">
                {lo.named.length || lo.historyLogs
                  ? `${lo.named.length} unused (${lo.named.map(n => n.key).join(', ') || '—'}) and ${lo.historyLogs} activity logs of deleted tasks.`
                  : 'None.'}
              </p>
            </div>
            {(lo.named.length > 0 || lo.historyLogs > 0) && (
              <button type="button" className="btn-ghost ts-btn" disabled={!!busy}
                onClick={() => remove('delete-leftovers', `Delete ${lo.named.length + lo.historyLogs} unused keys? They are not read by the app.`)}>
                {busy === 'delete-leftovers' ? 'Deleting…' : 'Delete'}
              </button>
            )}
          </div>
          <div className="ts-clean-row">
            <div>
              <strong>Attached images</strong>
              <p className="ts-intro ts-flush">
                {att.keys
                  ? `${att.keys} stored images, ${mb(att.bytes)}. File attachments were removed from the app; deleting also clears the attachment fields on tasks and in snapshots. Cannot be undone.`
                  : 'None stored. (Also clears any attachment fields left on tasks and in snapshots.)'}
              </p>
            </div>
            <button type="button" className="btn-ghost ts-btn ts-danger" disabled={!!busy}
              onClick={() => remove('delete-attachments', `Delete all ${att.keys} attached images (${mb(att.bytes)}) and clear attachments on every task and snapshot? This cannot be undone.`)}>
              {busy === 'delete-attachments' ? 'Deleting…' : 'Delete images'}
            </button>
          </div>
          <div className="ts-clean-row">
            <div>
              <strong>Old copies of converted task lists</strong>
              <p className="ts-intro ts-flush">
                {ob.length
                  ? `${ob.length} lists, ${mb(obBytes)}. Kept as a backup from before per-task storage. After deleting, Revert still works; rolling the code back to before per-task storage would need every list reverted first.`
                  : 'None.'}
              </p>
            </div>
            {ob.length > 0 && (
              <button type="button" className="btn-ghost ts-btn ts-danger" disabled={!!busy}
                onClick={() => remove('delete-old-backups', `Delete the old copies of ${ob.length} converted task lists (${mb(obBytes)})? Take a snapshot first if you want a backup.`)}>
                {busy === 'delete-old-backups' ? 'Deleting…' : 'Delete old copies'}
              </button>
            )}
          </div>
        </div>
      )}
      {msg && <p className="ts-intro">{msg}</p>}
    </section>
  )
}
