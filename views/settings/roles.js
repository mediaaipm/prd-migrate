import { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter } from '../../lib/router-compat'
import Nav from '../../components/Nav'
import PageHeader from '../../components/PageHeader'
import { apiFetch } from '../../lib/api-fetch'
import { ALL_PERMISSIONS } from '../../lib/permissions'
import PermGrid from '../../components/PermissionGrid'
import ProjectGrants from '../../components/ProjectGrants'
import { isSuperAdmin } from '../../lib/client-permissions'
import { DEFAULT_COLUMNS, labelForStatus } from '../../lib/kanban-columns'

// Mirrors slugify() in KanbanBoard so a restricted key matches a custom column's key.
const normStatus = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

// Order-free fingerprint of a policy, to tell whether the page holds unsaved edits.
const BUCKETS = ['user', 'admin', 'manager', 'teamlead', 'designlead', 'designer', 'qa', 'userRestrictedStatuses']
const fingerprint = p => JSON.stringify(BUCKETS.map(k => [...(p[k] || [])].sort()))

function RoleCard({ title, subtitle, perms, setPerms, footer }) {
  function toggle(perm) {
    setPerms(prev => prev.includes(perm) ? prev.filter(p => p !== perm) : [...prev, perm])
  }
  return (
    <section className="section-card roles-card" aria-label={title}>
      <div className="section-card-header roles-card-head">
        <span>{title}</span>
        <span className="roles-card-count">{perms.length} of {ALL_PERMISSIONS.length} on</span>
      </div>
      <div className="roles-card-body">
        <p className="roles-card-sub">{subtitle}</p>
        <PermGrid selected={perms} onToggle={toggle} />
        <div className="roles-row">
          <button type="button" className="btn-ghost btn-sm" onClick={() => setPerms([...ALL_PERMISSIONS])}>Select all</button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setPerms([])}>Clear all</button>
        </div>
        {footer}
      </div>
    </section>
  )
}

function StatusBlocklistCard({ statuses, setStatuses, columns, scopeName }) {
  const [custom, setCustom] = useState('')

  function toggle(key) {
    setStatuses(prev => prev.includes(key) ? prev.filter(s => s !== key) : [...prev, key])
  }
  function addCustom() {
    const key = normStatus(custom)
    if (!key) return
    setStatuses(prev => prev.includes(key) ? prev : [...prev, key])
    setCustom('')
  }

  // The selected project's actual columns (falls back to defaults for the global
  // scope), plus any restricted key that isn't a current column so every selected
  // status stays visible even if its column was later removed.
  const cols = (Array.isArray(columns) && columns.length) ? columns : DEFAULT_COLUMNS
  const known = cols.map(c => c.status)
  const extra = statuses.filter(s => !known.includes(s))
  // QA Review is never offered: it is how a dev hands a story to QA, so the server
  // drops it from every blocklist (NEVER_RESTRICTED in lib/role-policy.js).
  const chips = [...cols.map(c => ({ status: c.status, label: c.label })), ...extra.map(s => ({ status: s, label: labelForStatus(s) }))]
    .filter(c => c.status !== 'in-review')

  return (
    <section className="section-card roles-card" aria-label="Statuses users cannot set">
      <div className="section-card-header roles-card-head">
        <span>Statuses users cannot set</span>
        <span className="roles-card-count">{statuses.length} restricted</span>
      </div>
      <div className="roles-card-body">
        <p className="roles-card-sub">
          Regular users can move their tasks to any status <em>except</em> the ones selected below{scopeName ? <> — in <strong>{scopeName}</strong></> : ''}. Admins are never restricted. QA Review is always open, so devs can hand work to QA. QA may always move a story to Done (not one assigned to them).
        </p>
        <div className="perm-chips" role="group" aria-label="Restricted statuses">
          {chips.map(c => {
            const active = statuses.includes(c.status)
            return (
              <button
                key={c.status}
                type="button"
                onClick={() => toggle(c.status)}
                title={active ? `${c.label}: users cannot set this — click to allow` : `${c.label}: allowed — click to restrict`}
                aria-pressed={active}
                className={`perm-chip${active ? ' is-blocked' : ''}`}
              >
                {active ? <span aria-hidden="true">🚫 </span> : ''}{c.label}
              </button>
            )
          })}
        </div>
        <div className="roles-row">
          <input
            className="form-input roles-custom-input"
            placeholder="Add a custom status (e.g. Need Rework)"
            aria-label="Custom status to restrict"
            value={custom}
            onChange={e => setCustom(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCustom() } }}
          />
          <button type="button" className="btn-ghost btn-sm" onClick={addCustom} disabled={!custom.trim()}>Add</button>
        </div>
      </div>
    </section>
  )
}

export default function RolePolicyPage({ currentUser }) {
  const router = useRouter()
  const allowed = isSuperAdmin(currentUser)

  const [scope, setScope] = useState('global') // 'global' or a project slug
  const [projects, setProjects] = useState([])
  const [columns, setColumns] = useState(DEFAULT_COLUMNS)
  const [custom, setCustom] = useState(true)   // does this scope have its own policy?
  const [userPerms, setUserPerms] = useState([])
  const [adminPerms, setAdminPerms] = useState([])
  // Manager / Team lead / QA ceilings (lib/roles.js), keyed by policy bucket.
  const [teamPerms, setTeamPerms] = useState({ manager: [], teamlead: [], designlead: [], designer: [], qa: [] })
  const [restrictedStatuses, setRestrictedStatuses] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState('')
  const [msgError, setMsgError] = useState(false)
  const [savedPrint, setSavedPrint] = useState('')

  const scopeQuery = scope === 'global' ? '' : `?slug=${encodeURIComponent(scope)}`

  // Non-superadmins see nothing — bounce them to the home page.
  useEffect(() => {
    if (currentUser && !allowed) router.replace('/')
  }, [currentUser, allowed])

  useEffect(() => {
    if (!allowed) return
    apiFetch('/api/projects').then(r => r.ok ? r.json() : []).then(d => setProjects(d || [])).catch(() => {})
  }, [allowed])

  // Show the selected project's real columns in the status blocklist (global scope
  // falls back to the built-in defaults).
  useEffect(() => {
    if (!allowed) return
    if (scope === 'global') { setColumns(DEFAULT_COLUMNS); return }
    apiFetch(`/api/projects/${encodeURIComponent(scope)}/columns`)
      .then(r => r.ok ? r.json() : null)
      .then(d => setColumns(Array.isArray(d?.columns) && d.columns.length ? d.columns : DEFAULT_COLUMNS))
      .catch(() => setColumns(DEFAULT_COLUMNS))
  }, [allowed, scope])

  function applyPolicy(p) {
    setUserPerms(p.user || []); setAdminPerms(p.admin || []); setTeamPerms({ manager: p.manager || [], teamlead: p.teamlead || [], designlead: p.designlead || [], designer: p.designer || [], qa: p.qa || [] }); setRestrictedStatuses(p.userRestrictedStatuses || [])
    setSavedPrint(fingerprint(p))
  }

  const loadPolicy = useCallback(() => {
    if (!allowed) return
    setLoading(true); setMsg(''); setMsgError(false)
    apiFetch(`/api/admin/role-policy${scopeQuery}`)
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (d) {
          applyPolicy(d.policy || {})
          setCustom(scope === 'global' ? true : !!d.custom)
        } else {
          setSavedPrint(''); setMsg('Could not load this policy. Reload the page to try again.'); setMsgError(true)
        }
      })
      .catch(() => { setSavedPrint(''); setMsg('Could not load this policy. Reload the page to try again.'); setMsgError(true) })
      .finally(() => setLoading(false))
  }, [allowed, scope]) // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = !loading && !!savedPrint && fingerprint({ user: userPerms, admin: adminPerms, ...teamPerms, userRestrictedStatuses: restrictedStatuses }) !== savedPrint
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty

  // Leaving the page (reload / close) with edits that were never saved asks first.
  useEffect(() => {
    if (!dirty) return
    const onUnload = e => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [dirty])

  // Switching scope reloads the page's policy — ask before throwing edits away.
  function changeScope(next) {
    if (dirtyRef.current && !confirm(`You have unsaved changes to ${scopeName}. Switch anyway and lose them?`)) return
    setScope(next)
  }

  useEffect(() => { loadPolicy() }, [loadPolicy])

  async function handleSave() {
    setSaving(true); setMsg(''); setMsgError(false)
    try {
      const res = await apiFetch(`/api/admin/role-policy${scopeQuery}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: userPerms, admin: adminPerms, ...teamPerms, userRestrictedStatuses: restrictedStatuses }),
      })
      if (res.ok) {
        const d = await res.json()
        applyPolicy(d.policy || {})
        setCustom(true)
        setMsg(scope === 'global'
          ? 'Global default saved.'
          : 'Saved a project-specific policy. Status limits apply immediately; permission changes apply on the user’s next sign-in.')
      } else {
        const d = await res.json().catch(() => ({}))
        setMsg(d.error || 'Save failed.'); setMsgError(true)
      }
    } catch {
      setMsg('Save failed — check your connection and try again.'); setMsgError(true)
    } finally {
      setSaving(false)
    }
  }

  async function handleResetToGlobal() {
    if (scope === 'global') return
    if (!confirm('Remove this project’s custom policy and inherit the global default?')) return
    const res = await apiFetch(`/api/admin/role-policy${scopeQuery}`, { method: 'DELETE' })
    if (res.ok) { loadPolicy() } else {
      const d = await res.json().catch(() => ({}))
      alert(d.error || 'Reset failed.')
    }
  }

  async function handleApplyToAllAdmins() {
    if (!confirm('Overwrite every existing admin with this admin permission set? Per-admin overrides will be replaced.')) return
    const res = await apiFetch('/api/admin/users/bulk-permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: adminPerms }),
    })
    if (res.ok) {
      const d = await res.json()
      alert(`Updated ${d.updated} admin(s) to this permission set.`)
    } else {
      const d = await res.json().catch(() => ({}))
      alert(d.error || 'Failed to update admins.')
    }
  }

  // Render nothing for non-superadmins (and while auth resolves).
  if (!allowed) return null

  const scopeName = scope === 'global' ? 'Global default' : (projects.find(p => p.slug === scope)?.name || scope)

  return (
    <>
      <Nav />
      <main className="page roles-page">
        <PageHeader
          title="Access Control"
          subtitle="What each role can do, globally or per project. Roles are assigned under Admin → Users."
        />

        <section className="section-card roles-card">
          <div className="roles-scope">
            <label htmlFor="roles-scope">Configuring</label>
            <select
              id="roles-scope"
              className="form-input"
              value={scope}
              onChange={e => changeScope(e.target.value)}
            >
              <option value="global">Global default (all projects)</option>
              {projects.map(p => (
                <option key={p.slug} value={p.slug}>{p.name}</option>
              ))}
            </select>
            {scope !== 'global' && (
              custom
                ? <span className="roles-scope-state is-custom">Custom policy for this project</span>
                : <span className="roles-scope-state">Inheriting the global default — saving creates an override</span>
            )}
          </div>
        </section>

        {loading ? (
          <div className="roles-loading" role="status">Loading policy…</div>
        ) : (
          <>
            {[
              { key: 'manager', title: 'Manager', subtitle: 'Leads the team: adds stories, plans sprints, gives QA verdicts. No admin pages.' },
              { key: 'teamlead', title: 'Team lead', subtitle: 'Adds stories, can plan sprints (Update projects) and give QA verdicts.' },
              { key: 'designlead', title: 'Design lead', subtitle: 'A Team lead for design: adds stories, plans sprints, leads designers. Starts with the Team lead defaults.' },
              { key: 'designer', title: 'Designer', subtitle: 'Design work with a Dev’s rights: adds sub-tasks only, never a story. Starts with the Dev defaults.' },
            ].map(b => (
              <RoleCard
                key={b.key}
                title={`${b.title} role — ${scopeName}`}
                subtitle={b.subtitle}
                perms={teamPerms[b.key]}
                setPerms={next => setTeamPerms(t => ({ ...t, [b.key]: typeof next === 'function' ? next(t[b.key]) : next }))}
              />
            ))}

            <RoleCard
              title={`Dev role — ${scopeName}`}
              subtitle="Every regular team member (accounts made before roles existed are Devs). Adds sub-tasks only, never a story."
              perms={userPerms}
              setPerms={setUserPerms}
            />

            <RoleCard
              title={`QA role — ${scopeName}`}
              subtitle="A Dev's rights plus the QA board verdict (pass a story or send it back for rework), adding stories and putting them into sprints."
              perms={teamPerms.qa}
              setPerms={next => setTeamPerms(t => ({ ...t, qa: typeof next === 'function' ? next(t.qa) : next }))}
            />

            <RoleCard
              title={`Admin role — ${scopeName}`}
              subtitle="Capabilities admins have in this scope. An admin's effective permissions are this set intersected with their personal grant (Admin → Admins tab)."
              perms={adminPerms}
              setPerms={setAdminPerms}
              footer={scope === 'global' ? (
                <div>
                  <button type="button" className="btn-ghost btn-sm" onClick={handleApplyToAllAdmins}>
                    Apply to all existing admins
                  </button>
                </div>
              ) : null}
            />

            <StatusBlocklistCard statuses={restrictedStatuses} setStatuses={setRestrictedStatuses} columns={columns} scopeName={scopeName} />

            <div className={`roles-savebar${dirty ? ' is-dirty' : ''}`}>
              <button type="button" className="btn-primary" onClick={handleSave} disabled={saving || !savedPrint}>
                {saving ? 'Saving…' : scope === 'global' ? 'Save global default' : 'Save project policy'}
              </button>
              {dirty && !saving && (
                <button type="button" className="btn-ghost" onClick={loadPolicy}>Discard changes</button>
              )}
              {scope !== 'global' && custom && (
                <button type="button" className="btn-ghost" onClick={handleResetToGlobal}>
                  Reset to global default
                </button>
              )}
              <span className={`roles-savebar-msg${msgError ? ' is-error' : dirty ? ' is-dirty' : ''}`} role="status" aria-live="polite">
                {msg && !dirty ? msg : msgError ? msg : dirty ? 'Unsaved changes' : ''}
              </span>
            </div>
            <p className="roles-note">
              Status limits apply immediately; role-permission changes take effect on each user's next sign-in.
            </p>

            {scope !== 'global' && <ProjectGrants slug={scope} scopeName={scopeName} />}
          </>
        )}
      </main>
    </>
  )
}
