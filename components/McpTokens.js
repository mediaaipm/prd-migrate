import { useState, useEffect, useCallback } from 'react'
import { apiFetch } from '../lib/api-fetch'

// The MCP section: personal API tokens for /api/mcp (lib/api-tokens.js) — create,
// list, revoke — plus setup snippets for the common MCP clients. A token acts as this
// account with its current permissions and is shown once. Rendered on the MCP page
// (views/settings/tokens.js) only — account menu → API tokens (MCP).
// The list also holds connector sign-ins (OAuth, lib/oauth.js) — kind 'oauth' —
// which the person revokes the same way.
function when(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function Copy({ text, label = 'Copy', what }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn-ghost btn-sm"
      aria-label={what && !done ? `${label} ${what}` : undefined}
      aria-live="polite"
      onClick={() => { navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }).catch(() => {}) }}
    >{done ? 'Copied' : label}</button>
  )
}

export default function McpTokens() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [label, setLabel] = useState('')
  const [days, setDays] = useState(90)
  const [busy, setBusy] = useState(false)
  const [fresh, setFresh] = useState(null) // { token, info } — shown once
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const url = `${origin}/api/mcp`

  const load = useCallback(() => apiFetch('/api/auth/tokens')
    .then(async r => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || 'Could not load tokens.'); setData(d); setDays(d.defaultDays || 90) })
    .catch(e => setError(e.message)), [])
  useEffect(() => { load() }, [load])

  async function create(e) {
    e.preventDefault()
    setBusy(true); setError('')
    try {
      const r = await apiFetch('/api/auth/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label, days }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) { setError(d.error || 'Could not create the token.'); return }
      setFresh(d); setLabel('')
      load()
    } finally { setBusy(false) }
  }

  async function revoke(t) {
    if (!confirm(`Revoke “${t.label}”? Anything using it stops working at once.`)) return
    const r = await apiFetch(`/api/auth/tokens?id=${encodeURIComponent(t.id)}`, { method: 'DELETE' })
    if (!r.ok) { setError((await r.json().catch(() => ({}))).error || 'Could not revoke.'); return }
    if (fresh?.info?.id === t.id) setFresh(null)
    load()
  }

  const token = fresh?.token || '<your token>'
  const snippets = [
    { name: 'Claude Code', text: `claude mcp add --transport http task-manager ${url} --header "Authorization: Bearer ${token}"` },
    { name: 'Cursor (.cursor/mcp.json)', text: JSON.stringify({ mcpServers: { 'task-manager': { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2) },
    { name: 'Claude Desktop (claude_desktop_config.json, via mcp-remote)', text: JSON.stringify({ mcpServers: { 'task-manager': { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH}'], env: { AUTH: `Bearer ${token}` } } } }, null, 2) },
  ]

  return (
    <>

        {error && <div className="kanban-col-error" role="alert">{error}</div>}
        {!data && !error && <div className="section-card tok-loading" role="status">Loading your tokens…</div>}
        {data?.unavailable && <div className="section-card epic-empty">{data.unavailable}</div>}

        {fresh && (
          <section className="section-card tok-fresh" role="status">
            <div className="tok-fresh-head"><strong>New token “{fresh.info.label}”</strong> — copy it now. It is not shown again.</div>
            <div className="tok-fresh-row">
              <code className="tok-code">{fresh.token}</code>
              <Copy text={fresh.token} what="the new token" />
            </div>
          </section>
        )}

        {data && !data.unavailable && (
          <section className="section-card tok-card" aria-labelledby="tok-list-h">
            <div className="tok-section-head">
              <h2 id="tok-list-h" className="tok-h">Your tokens and connected apps</h2>
              <span className="tok-count">{data.tokens.length} of {data.max}</span>
            </div>
            <form className="tok-form" onSubmit={create}>
              <input className="form-input" placeholder="Name, e.g. Claude Code on my laptop" maxLength={60} value={label} onChange={e => setLabel(e.target.value)} aria-label="Token name" />
              <select className="form-input" value={days} onChange={e => setDays(Number(e.target.value))} aria-label="Expires after">
                {(data.expiryDays || []).map(d => <option key={d} value={d}>Expires in {d} days</option>)}
              </select>
              <button type="submit" className="btn-primary" disabled={busy || data.tokens.length >= data.max}>{busy ? 'Creating…' : 'Create token'}</button>
            </form>
            {data.tokens.length >= data.max && <p className="tok-note">You have reached the limit of {data.max}. Revoke one to create another.</p>}
            {data.tokens.length === 0 ? <p className="tok-empty">No tokens or connected apps yet. Create a token above, or connect with sign-in below.</p> : (
              <div className="tok-table-wrap">
              <table className="tok-table">
                <thead><tr><th>Name</th><th>Created</th><th>Expires</th><th>Last used</th><th /></tr></thead>
                <tbody>
                  {data.tokens.map(t => (
                    <tr key={t.id} className={t.expired ? 'is-expired' : ''}>
                      <td>{t.label}{t.kind === 'oauth' && <span className="tok-kind">Connected app</span>}</td>
                      <td>{when(t.createdAt)}</td>
                      <td>{t.expired ? 'Expired' : when(t.expiresAt)}</td>
                      <td>{t.lastUsedAt ? when(t.lastUsedAt) : 'Never'}</td>
                      <td className="tok-actions"><button type="button" className="btn-ghost btn-sm" onClick={() => revoke(t)} aria-label={`Revoke ${t.label}`}>Revoke</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
            <p className="tok-note">Up to {data.max} tokens and connected apps. A token stops working when it expires, when you revoke it, or when your password changes. Treat it like a password.</p>
          </section>
        )}

        <section className="section-card tok-card">
          <h2 className="tok-h">Connect with sign-in (recommended)</h2>
          <p className="tok-note">Server URL: <code>{url}</code> <Copy text={url} label="Copy URL" /></p>
          <ul className="tok-steps">
            <li><strong>claude.ai / Claude Desktop</strong> — Settings → Connectors → Add custom connector → paste the URL. On a Team or Enterprise plan an owner adds it once for everyone.</li>
            <li><strong>Then each person clicks Connect</strong> and signs in to the task manager with their own account. Claude then acts as that person, with their permissions — never as whoever added the connector.</li>
            <li><strong>Claude Code</strong> — <code>claude mcp add --transport http task-manager {url}</code>, then run <code>/mcp</code> and choose Authenticate.</li>
          </ul>
          <p className="tok-note">Connected apps appear in the list above; revoke one to disconnect it.</p>
        </section>

        <section className="section-card tok-card">
          <h2 className="tok-h">Connect with a token</h2>
          <p className="tok-note tok-warn">A token is you. Use it only in a tool on your own machine — never in a connector or config other people use.</p>
          <p className="tok-note">Server URL: <code>{url}</code> · Streamable HTTP · header <code>Authorization: Bearer &lt;token&gt;</code>{fresh ? '' : ' — create a token above and these fill in with it'}.</p>
          {snippets.map(s => (
            <div key={s.name} className="tok-snippet">
              <div className="tok-snippet-head"><span>{s.name}</span><Copy text={s.text} what={`${s.name} setup`} /></div>
              <pre className="tok-pre">{s.text}</pre>
            </div>
          ))}
          <p className="tok-note">What it can do: read projects, tasks, My tasks, sprints, epics, the QA board, Insights, teams and people; create and edit tasks and sub-tasks, change status, comment, tick acceptance criteria, give QA verdicts, create and edit epics, link stories to epics, plan sprints. It cannot delete anything or change admin settings — and everything is limited to what your account may do in the app.</p>
        </section>
    </>
  )
}
