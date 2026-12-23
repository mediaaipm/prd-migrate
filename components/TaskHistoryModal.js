import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../lib/api-fetch'
import { labelForStatus } from '../lib/kanban-columns'

const ACTION_META = {
  created:        { icon: '✨', verb: 'created this task' },
  updated:        { icon: '✏️', verb: 'updated' },
  commented:      { icon: '💬', verb: 'added a comment' },
  comment_removed:{ icon: '🗑', verb: 'removed a comment' },
  archived:       { icon: '📦', verb: 'archived this task' },
  restored:       { icon: '♻️', verb: 'restored this task' },
  qa_passed:      { icon: '✅', verb: 'passed QA review' },
  qa_dev_passed:  { icon: '🧪', verb: 'passed it on the dev environment' },
  qa_rework:      { icon: '↩️', verb: 'sent it back for rework' },
}

function actorName(actor) {
  if (!actor) return 'Someone'
  return actor.name || actor.username || 'Someone'
}

const SYNTHETIC_LABEL = { created: 'Task created', updated: 'Last edited' }

// "23 Dec 2026, 11:12 · 3h ago" — the relative part only for the last week.
function when(ts) {
  const d = new Date(ts || '')
  if (Number.isNaN(d.getTime())) return ''
  const abs = d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  const m = Math.round((Date.now() - d.getTime()) / 60000)
  const rel = m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : m < 10080 ? `${Math.round(m / 1440)}d ago` : ''
  return rel ? `${abs} · ${rel}` : abs
}

// Status / priority changes are logged as raw keys ("in-progress"); show the board's names.
function shownValue(field, v, columns) {
  if (v == null || v === '' || v === '—') return v
  if (field === 'status') return (columns || []).find(c => c.status === v)?.label || labelForStatus(v)
  if (field === 'priority') return String(v).charAt(0).toUpperCase() + String(v).slice(1)
  return v
}

function HistoryEntry({ entry, columns }) {
  const meta = ACTION_META[entry.action] || { icon: '•', verb: entry.action }
  const at = when(entry.timestamp)
  // Synthetic entries are reconstructed from the task's own timestamps when no
  // detailed activity was recorded — we don't know who, so skip the actor.
  if (entry.synthetic) {
    return (
      <li className="thist-item">
        <span className="thist-icon" aria-hidden>{meta.icon}</span>
        <div className="thist-body">
          <div className="thist-line">
            <span className="thist-verb">{SYNTHETIC_LABEL[entry.action] || meta.verb}</span>
          </div>
          <div className="thist-time">{at}</div>
        </div>
      </li>
    )
  }
  return (
    <li className="thist-item">
      <span className="thist-icon" aria-hidden>{meta.icon}</span>
      <div className="thist-body">
        <div className="thist-line">
          <span className="thist-actor">{actorName(entry.actor)}</span>{' '}
          <span className="thist-verb">{meta.verb}</span>
        </div>
        {entry.action === 'updated' && Array.isArray(entry.changes) && (
          <ul className="thist-changes">
            {entry.changes.map((c, i) => (
              <li key={i} className="thist-change">
                <span className="thist-field">{c.label || c.field}</span>{' '}
                <span className="thist-from">{shownValue(c.field, c.from, columns)}</span>
                <span className="thist-arrow" aria-label="changed to"> → </span>
                <span className="thist-to">{shownValue(c.field, c.to, columns)}</span>
              </li>
            ))}
          </ul>
        )}
        {(entry.action === 'qa_rework' || entry.action === 'qa_passed' || entry.action === 'qa_dev_passed') && entry.meta?.note && (
          <div className="thist-comment">“{entry.meta.note}”</div>
        )}
        {entry.action === 'commented' && entry.meta?.text && (
          <div className="thist-comment">“{entry.meta.text}”</div>
        )}
        <div className="thist-time">{at}</div>
      </div>
    </li>
  )
}

// Activity log for a single task, viewable by anyone with project access.
// `apiBase` is the tasks collection
// endpoint (e.g. /api/projects/foo/tasks); history lives at `${apiBase}/${task.id}/history`.
// `columns` (optional): the project's board columns, to name status changes.
export default function TaskHistoryModal({ apiBase, task, label, onClose, columns = null }) {
  const [history, setHistory] = useState(null)
  const [error, setError] = useState('')
  const panelRef = useRef(null)
  useEffect(() => { panelRef.current?.focus() }, [])

  useEffect(() => {
    let live = true
    setHistory(null); setError('')
    apiFetch(`${apiBase}/${task.id}/history`)
      .then(r => {
        if (r.status === 403) throw new Error('You do not have access to this project.')
        return r.ok ? r.json() : Promise.reject(new Error('Failed to load activity.'))
      })
      .then(data => { if (live) setHistory(Array.isArray(data) ? data : []) })
      .catch(e => { if (live) setError(e.message || 'Failed to load activity.') })
    return () => { live = false }
  }, [apiBase, task.id])

  return (
    <div className="thist-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      {/* Esc while focus is inside closes it (inside the task card, the card's own Esc
          handler closes this first). */}
      <div
        className="thist-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Activity${label ? ` — ${label}` : ''}`}
        tabIndex={-1}
        ref={panelRef}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
      >
        <div className="kanban-modal-header">
          <span>Activity{label ? ` — ${label}` : ''}</span>
          <button className="kanban-modal-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
        </div>
        <div className="thist-task-title">{task.title}</div>
        <div className="thist-content">
          {error ? (
            <div className="thist-empty thist-error">{error}</div>
          ) : history === null ? (
            <div className="thist-empty" role="status">Loading activity…</div>
          ) : history.length === 0 ? (
            <div className="thist-empty">No activity recorded yet.</div>
          ) : (
            <>
              {history.some(e => e.synthetic) && (
                <div className="thist-note">Detailed activity wasn’t tracked for this task — showing created and last-edited times only.</div>
              )}
              <ul className="thist-list">
                {history.map(e => <HistoryEntry key={e.id} entry={e} columns={columns} />)}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
