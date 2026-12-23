import { useState, useEffect } from 'react'
import { apiFetch } from '../lib/api-fetch'

// "Move to version…" from a story's ⋯ menu: the story and all its sub-tasks move to
// another version's task list (server/api/projects/[slug]/move-story.js). `version`
// = where it is now, `versions` = the project's version list.
export default function MoveVersionModal({ slug, task, label, version, versions, onClose, onMoved }) {
  const targets = versions.filter(v => v.version !== version).map(v => ({ value: v.version, text: `v${v.version}` }))
  const [to, setTo] = useState(targets[0]?.value ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const subCount = countDescendants(task)

  // Esc closes even when focus isn't inside the dialog (no target version = nothing focused).
  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape' && !busy) onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  async function submit() {
    setBusy(true); setError('')
    try {
      const r = await apiFetch(`/api/projects/${slug}/move-story`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, fromVersion: version || null, toVersion: to || null }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || `Move failed (${r.status})`)
      onMoved?.(data)
      onClose()
    } catch (e) { setError(e.message); setBusy(false) }
  }

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className="kanban-modal" role="dialog" aria-modal="true" aria-label="Move to version">
        <div className="kanban-modal-header">
          <span>Move to version</span>
          <button className="kanban-modal-close" onClick={onClose} disabled={busy} aria-label="Close">✕</button>
        </div>
        <div className="task-form">
          {error && <div className="kanban-col-error" role="alert">{error}</div>}
          <div className="move-version-story">{label ? <strong>{label}</strong> : null} {task.title}</div>
          {targets.length === 0 ? (
            <div className="task-form-hint">This project has no other version to move it to.</div>
          ) : (
            <label className="task-form-date">
              <span className="task-form-date-label">Move to</span>
              <select className="form-input" value={to} onChange={e => setTo(e.target.value)} autoFocus>
                {targets.map(t => <option key={t.value || '__none'} value={t.value}>{t.text}</option>)}
              </select>
            </label>
          )}
          <div className="task-form-hint">
            {subCount ? `Its ${subCount} sub-task${subCount === 1 ? '' : 's'} move with it. ` : ''}
            The ID, sprint, epics, comments and history stay the same.
          </div>
          <div className="sprint-modal-actions">
            <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="btn-primary" onClick={submit} disabled={busy || targets.length === 0}>{busy ? 'Moving…' : `Move${to ? ` to v${to}` : ''}`}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

function countDescendants(node) {
  let n = 0
  for (const c of node?.children || []) n += 1 + countDescendants(c)
  return n
}
