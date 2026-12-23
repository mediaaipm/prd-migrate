import { useEffect, useState } from 'react'
import { apiFetch } from '../lib/api-fetch'
import { assigneesUrl } from '../lib/config-cache'
import { PERMISSION_LABELS } from '../lib/permissions'
import { roleLabel } from '../lib/roles'
import PermGrid from './PermissionGrid'

// Settings → Roles, with a project picked: extra rights for specific people in THIS
// project only (lib/project-grants.js) — e.g. let one Dev add user stories here and
// nowhere else. Additive to their role; super admin only (the page already is).
export default function ProjectGrants({ slug, scopeName }) {
  const [grants, setGrants] = useState({})
  const [people, setPeople] = useState([])
  const [editing, setEditing] = useState(null)   // { name, perms, isNew }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    setGrants({}); setEditing(null); setError('')
    apiFetch(`/api/admin/project-grants?slug=${encodeURIComponent(slug)}`)
      .then(r => (r.ok ? r.json() : { grants: {} })).then(d => { if (live) setGrants(d.grants || {}) }).catch(() => {})
    return () => { live = false }
  }, [slug])
  useEffect(() => {
    apiFetch(assigneesUrl()).then(r => (r.ok ? r.json() : [])).then(a => setPeople(Array.isArray(a) ? a : [])).catch(() => {})
  }, [])

  async function save(name, perms) {
    setBusy(true); setError('')
    try {
      const r = await apiFetch(`/api/admin/project-grants?slug=${encodeURIComponent(slug)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, permissions: perms }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.error || 'Could not save.')
      setGrants(d.grants || {})
      setEditing(null)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const rows = Object.entries(grants)
  const roleOf = name => people.find(p => p.name === name)?.role || ''
  const candidates = people.filter(p => !grants[p.name] && p.role !== 'superadmin')

  return (
    <section className="section-card pgrants">
      <div className="pgrants-head">
        <div>
          <div className="pgrants-title">People with extra rights — {scopeName}</div>
          <div className="pgrants-sub">Give one person a right in this project only, on top of their role — e.g. let a Dev <strong>Add user stories</strong> here and nowhere else.</div>
        </div>
        {!editing && (
          <button className="btn-ghost" onClick={() => setEditing({ name: candidates[0]?.name || '', perms: ['story:create'], isNew: true })} disabled={!candidates.length}>+ Add person</button>
        )}
      </div>
      {error && <div className="kanban-col-error" role="alert">{error}</div>}

      {rows.length === 0 && !editing && <div className="pgrants-empty">Nobody has extra rights in this project.</div>}
      {rows.length > 0 && (
        <ul className="pgrants-list">
          {rows.map(([name, perms]) => (
            <li key={name}>
              <div className="pgrants-who"><strong>{name}</strong>{roleOf(name) && <span className="pgrants-role">{roleLabel(roleOf(name))}</span>}</div>
              <div className="pgrants-perms">{perms.map(p => <span key={p} className="pgrants-chip">{PERMISSION_LABELS[p] || p}</span>)}</div>
              <div className="pgrants-actions">
                <button type="button" className="btn-ghost epic-btn-sm" onClick={() => setEditing({ name, perms: [...perms], isNew: false })} disabled={busy} aria-label={`Edit ${name}'s extra rights`}>Edit</button>
                <button type="button" className="btn-ghost epic-btn-sm" aria-label={`Remove ${name}'s extra rights`} onClick={() => { if (confirm(`Remove ${name}'s extra rights in ${scopeName}?`)) save(name, []) }} disabled={busy}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <div className="pgrants-edit">
          {editing.isNew ? (
            <label className="task-form-date">
              <span className="task-form-date-label">Person</span>
              <select className="form-input" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })}>
                {candidates.map(p => <option key={p.name} value={p.name}>{p.name}{p.role ? ` — ${roleLabel(p.role)}` : ''}</option>)}
              </select>
            </label>
          ) : <div className="pgrants-who"><strong>{editing.name}</strong></div>}
          <PermGrid
            selected={editing.perms}
            onToggle={perm => setEditing(e => ({ ...e, perms: e.perms.includes(perm) ? e.perms.filter(p => p !== perm) : [...e.perms, perm] }))}
          />
          <div className="sprint-modal-actions">
            <button className="btn-ghost" onClick={() => setEditing(null)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={() => save(editing.name, editing.perms)} disabled={busy || !editing.name}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      )}
      <p className="pgrants-note">Takes effect within a minute. The person still needs to be able to see this project (Admin → Users → Access).</p>
    </section>
  )
}
