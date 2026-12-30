import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useColumns } from '../lib/kanban-columns'
import AutoTextarea from './AutoTextarea'
import {
  createSprint, updateSprint, completeSprint, fetchSprintConfig, saveSprintConfig,
  WEEKDAYS, dateRange, fmtDay, sprintProgress,
} from '../lib/sprints'
import { markSprintComplete, sprintComplete } from '../lib/sprint-complete'

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

// A sprint's goal / description as read-only text: clamped to a few lines with a
// "Show more" toggle when it runs longer, so a long description is never cut off
// for good (and never scrolls inside a tiny box).
export function ExpandableText({ text, className = 'sprint-desc' }) {
  const ref = useRef(null)
  const [open, setOpen] = useState(false)
  const [overflows, setOverflows] = useState(false)
  useIsoLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return undefined
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [text, open])
  if (!text) return null
  return (
    <div className="sprint-desc-wrap">
      <div ref={ref} className={`${className}${open ? '' : ' is-clamped'}${overflows && !open ? ' is-fading' : ''}`}>{text}</div>
      {(overflows || open) && (
        <button type="button" className="sprint-desc-toggle" aria-expanded={open} onClick={e => { e.stopPropagation(); setOpen(o => !o) }}>
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
}

// The board's own column names ("QA Review", "Rework"), not raw status keys.
function useStatusName(slug) {
  const columns = useColumns(slug)
  return useMemo(() => {
    const m = Object.fromEntries(columns.map(c => [c.status, c.label]))
    return st => m[st || 'todo'] || String(st || 'todo').replace(/-/g, ' ')
  }, [columns])
}

// Shared dialog shell. Esc closes it from anywhere on the page (not only while focus
// is inside), unless something on top already handled that Esc (an open menu, or the
// task card, which stops the event itself). Focus moves into the dialog on open and
// back to whatever opened it on close. Cmd/Ctrl+Enter runs `onSubmit` when given.
function Modal({ title, onClose, onSubmit, wide, children }) {
  const panelRef = useRef(null)
  const titleId = useId()
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  // Read during the first render — before a field's autoFocus moves focus inside.
  const [opener] = useState(() => (typeof document !== 'undefined' ? document.activeElement : null))
  useEffect(() => {
    const panel = panelRef.current
    if (panel && !panel.contains(document.activeElement)) panel.focus()
    const onKey = e => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus()
    }
  }, [opener])
  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div
        ref={panelRef}
        className={`kanban-modal sprint-modal${wide ? ' sprint-modal--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={e => { if (onSubmit && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSubmit() } }}
      >
        <div className="kanban-modal-header">
          <span id={titleId}>{title}</span>
          <button type="button" className="kanban-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="task-form">{children}</div>
      </div>
    </div>
  )
}

function useSubmit(fn, onDone) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(...args) {
    setBusy(true); setError('')
    try { const r = await fn(...args); setBusy(false); onDone?.(r) } catch (e) { setError(e.message); setBusy(false) }
  }
  return { busy, error, run }
}

// --- Create / edit ------------------------------------------------------------------

// A new sprint's dates come from the cadence — the server fills them in when left
// blank, and the preview here shows which slot that will be.
export function SprintFormModal({ slug, sprint, defaults, onClose, onSaved }) {
  const editing = !!sprint?.id
  const [form, setForm] = useState(() => ({
    name: sprint?.name || '',
    goal: sprint?.goal || '',
    description: sprint?.description || '',
    startDate: sprint?.startDate || defaults?.startDate || '',
    endDate: sprint?.endDate || defaults?.endDate || '',
    capacityPoints: sprint?.capacityPoints ?? '',
  }))
  const set = k => e => setForm(p => ({ ...p, [k]: e.target.value }))
  const { busy, error, run } = useSubmit(async () => {
    const body = { ...form, capacityPoints: form.capacityPoints === '' ? null : Number(form.capacityPoints) }
    return editing ? updateSprint(slug, sprint.id, body) : createSprint(slug, body)
  }, r => { onSaved?.(r); onClose() })
  // A hint only — the server judges the dates.
  const datesBackwards = !!(form.startDate && form.endDate && form.endDate < form.startDate)

  return (
    <Modal title={editing ? `Edit ${sprint.name}` : 'New sprint'} onClose={onClose} onSubmit={busy ? undefined : () => run()}>
      {error && <div className="kanban-col-error">{error}</div>}
      <label className="sprint-field">
        <span className="task-form-date-label">Name</span>
        <input className="form-input" placeholder={editing ? 'Sprint name' : 'Name (blank = next “Sprint N”)'} value={form.name} onChange={set('name')} autoFocus maxLength={120} />
      </label>
      <label className="sprint-field">
        <span className="task-form-date-label">Goal</span>
        <AutoTextarea className="form-input sprint-textarea" placeholder="The one outcome this sprint must deliver (optional)" value={form.goal} onChange={set('goal')} minRows={2} maxHeight={200} maxLength={500} />
      </label>
      <label className="sprint-field">
        <span className="task-form-date-label">Description</span>
        <AutoTextarea className="form-input sprint-textarea" placeholder="Scope, focus areas, notes for the team (optional)" value={form.description} onChange={set('description')} minRows={4} maxHeight={0.5} maxLength={4000} />
      </label>
      <div className="task-form-row">
        <label className="task-form-date">
          <span className="task-form-date-label">Start</span>
          <input className="form-input" type="date" value={form.startDate} onChange={set('startDate')} disabled={sprint?.status === 'completed'} />
        </label>
        <label className="task-form-date">
          <span className="task-form-date-label">End</span>
          <input className="form-input" type="date" value={form.endDate} onChange={set('endDate')} disabled={sprint?.status === 'completed'} />
        </label>
        <label className="task-form-date">
          <span className="task-form-date-label">Capacity (points)</span>
          <input className="form-input" type="number" min="0" step="0.5" placeholder="optional" value={form.capacityPoints} onChange={set('capacityPoints')} title="Points the team can take on (optional)" />
        </label>
      </div>
      {datesBackwards && <div className="task-form-hint sprint-form-warn" role="alert">The end date is before the start date.</div>}
      {!editing && <div className="task-form-hint">Leave the dates blank to take the next slot on the project's cadence. New sprints start as <strong>Planned</strong>.</div>}
      <div className="sprint-modal-actions">
        <button className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn-primary" onClick={() => run()} disabled={busy}>{busy ? 'Saving…' : editing ? 'Save' : 'Create sprint'}</button>
      </div>
    </Modal>
  )
}

// --- Complete ------------------------------------------------------------------------

// Shows what closing will do before it happens: what landed, what rolls over and where
// it goes. The review notes are optional and can be edited later from the sprint list.
export function CompleteSprintModal({ slug, sprint, nextSprint, onClose, onDone }) {
  const p = sprintProgress(sprint)
  const statusName = useStatusName(slug)
  // A story in QA review counts as finished and is not carried (lib/sprint-complete.js).
  const unfinished = markSprintComplete(sprint.stories || []).filter(t => !sprintComplete(t))
  const [review, setReview] = useState({ wentWell: '', toImprove: '' })
  const { busy, error, run } = useSubmit(() => completeSprint(slug, sprint.id, review), r => { onDone?.(r); onClose() })

  return (
    <Modal title={`Complete ${sprint.name}`} onClose={onClose} wide>
      {error && <div className="kanban-col-error">{error}</div>}
      <div className="sprint-summary-grid">
        <div><strong>{p.storiesDone}/{p.stories}</strong><span>stories done</span></div>
        <div><strong>{p.tasksDone - p.storiesDone}/{p.tasks - p.stories}</strong><span>tasks done</span></div>
        <div><strong>{p.pointsDone}/{p.points}</strong><span>points done</span></div>
        <div><strong>{unfinished.length}</strong><span>to carry over</span></div>
      </div>
      {unfinished.length > 0 ? (
        <div className="sprint-carry-box">
          <div className="sprint-carry-head">
            {unfinished.length} unfinished {unfinished.length === 1 ? 'story moves' : 'stories move'} to <strong>{nextSprint ? nextSprint.name : 'a new sprint on your cadence'}</strong>
            {nextSprint && <span className="epic-muted"> ({dateRange(nextSprint)})</span>}
          </div>
          {unfinished.map(t => (
            <div key={t.id} className="sprint-carry-row">
              <span className="task-number">{t.number}</span>
              <span className="sprint-carry-title">{t.title}</span>
              <span className="epic-task-status">{statusName(t.status)}</span>
              {Number(t.carryOver) > 0 && <span className="carry-badge carry-badge--hot" title={`Will have been carried over ${Number(t.carryOver) + 1}×`}>↻ {Number(t.carryOver) + 1}</span>}
            </div>
          ))}
        </div>
      ) : (
        <div className="task-form-hint">Every story is done or in QA review — nothing to carry over.</div>
      )}
      <label className="sprint-field">
        <span className="task-form-date-label">What went well <span className="sprint-field-opt">(optional)</span></span>
        <textarea className="form-input sprint-textarea" rows={3} value={review.wentWell} onChange={e => setReview(r => ({ ...r, wentWell: e.target.value }))} />
      </label>
      <label className="sprint-field">
        <span className="task-form-date-label">What to improve <span className="sprint-field-opt">(optional)</span></span>
        <textarea className="form-input sprint-textarea" rows={3} value={review.toImprove} onChange={e => setReview(r => ({ ...r, toImprove: e.target.value }))} />
      </label>
      <div className="sprint-modal-actions">
        <button className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn-primary" onClick={() => run()} disabled={busy}>{busy ? 'Completing…' : 'Complete sprint'}</button>
      </div>
    </Modal>
  )
}

// --- Review (completed sprint) -------------------------------------------------------

export function SprintReviewModal({ slug, sprint, canEdit, onClose }) {
  const sum = sprint.summary || {}
  const [review, setReview] = useState({ wentWell: sprint.review?.wentWell || '', toImprove: sprint.review?.toImprove || '' })
  const { busy, error, run } = useSubmit(() => updateSprint(slug, sprint.id, { review }), onClose)
  const scope = (sum.committedStories || 0) + (sum.addedStories || 0)

  return (
    <Modal title={`${sprint.name} — review`} onClose={onClose} onSubmit={canEdit && !busy ? () => run() : undefined} wide>
      {error && <div className="kanban-col-error">{error}</div>}
      <div className="epic-muted">
        {dateRange(sprint)} · {sprint.autoCompleted ? 'closed automatically at its end date' : `completed${sprint.completedBy ? ` by ${sprint.completedBy}` : ''}`}
        {sprint.completedAt && ` on ${fmtDay(sprint.completedAt.slice(0, 10), true)}`}
      </div>
      {sprint.goal && <div className="sprint-goal">🎯 {sprint.goal}</div>}
      <ExpandableText text={sprint.description} />
      {sprint.summary ? (
        <div className="sprint-summary-grid">
          <div><strong>{sum.completedStories}/{scope}</strong><span>stories done</span></div>
          <div><strong>{sum.committedStories}</strong><span>committed at start</span></div>
          <div><strong>{sum.addedStories}</strong><span>added mid-sprint</span></div>
          <div><strong>{sum.carriedStories}</strong><span>carried over</span></div>
          <div><strong>{sum.completedPoints}/{sum.totalPoints}</strong><span>points done</span></div>
          <div><strong>{scope ? Math.round((sum.completedStories / scope) * 100) : 0}%</strong><span>commitment met</span></div>
        </div>
      ) : (
        <div className="task-form-hint">This sprint closed before summaries were recorded.</div>
      )}
      <label className="sprint-field">
        <span className="task-form-date-label">What went well</span>
        <textarea className="form-input sprint-textarea" rows={3} value={review.wentWell} disabled={!canEdit} onChange={e => setReview(r => ({ ...r, wentWell: e.target.value }))} />
      </label>
      <label className="sprint-field">
        <span className="task-form-date-label">What to improve</span>
        <textarea className="form-input sprint-textarea" rows={3} value={review.toImprove} disabled={!canEdit} onChange={e => setReview(r => ({ ...r, toImprove: e.target.value }))} />
      </label>
      <div className="sprint-modal-actions">
        <button className="btn-ghost" onClick={onClose} disabled={busy}>Close</button>
        {canEdit && <button className="btn-primary" onClick={() => run()} disabled={busy}>{busy ? 'Saving…' : 'Save notes'}</button>}
      </div>
    </Modal>
  )
}

// --- Cadence -------------------------------------------------------------------------

export function CadenceModal({ slug, onClose }) {
  const [config, setConfig] = useState(null)
  const [preview, setPreview] = useState(null)
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    fetchSprintConfig(slug).then(r => { setConfig(r.config); setPreview(r.preview) }).catch(e => setLoadError(e.message))
  }, [slug])
  const { busy, error, run } = useSubmit(() => saveSprintConfig(slug, config), onClose)

  // Live preview of the next slot, computed the same way as the server.
  const local = config && (() => {
    const today = new Date()
    const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const start = new Date(today)
    start.setDate(start.getDate() + ((config.startDay - start.getDay() + 7) % 7))
    const end = new Date(start)
    end.setDate(end.getDate() + (config.lengthWeeks - 1) * 7 + ((config.endDay - config.startDay + 7) % 7))
    return { startDate: iso(start), endDate: iso(end) }
  })()
  const shown = local || preview
  const setNum = k => e => setConfig(c => ({ ...c, [k]: Number(e.target.value) }))
  // Sprint board columns: the project's columns minus Backlog (the sprint board never
  // shows it — planned work is never in the backlog). Hidden ones are listed in
  // config.hiddenStatuses; at least one column always stays on.
  const allCols = useColumns(slug)
  const boardCols = allCols.filter(c => c.status !== 'backlog')
  const hiddenSet = new Set(config?.hiddenStatuses || [])
  const visibleCount = boardCols.filter(c => !hiddenSet.has(c.status)).length
  const toggleCol = status => setConfig(c => {
    const list = c.hiddenStatuses || []
    return { ...c, hiddenStatuses: list.includes(status) ? list.filter(x => x !== status) : [...list, status] }
  })

  return (
    <Modal title="Sprint settings" onClose={onClose} onSubmit={config && !busy ? () => run() : undefined}>
      {(error || loadError) && <div className="kanban-col-error">{error || loadError}</div>}
      {!config ? <div className="epic-muted">Loading…</div> : (
        <>
          <div className="task-form-row">
            <label className="task-form-date">
              <span className="task-form-date-label">Length</span>
              <select className="form-input" value={config.lengthWeeks} onChange={setNum('lengthWeeks')}>
                {[1, 2, 3, 4, 5, 6].map(n => <option key={n} value={n}>{n} week{n > 1 ? 's' : ''}</option>)}
              </select>
            </label>
            <label className="task-form-date">
              <span className="task-form-date-label">Starts on</span>
              <select className="form-input" value={config.startDay} onChange={setNum('startDay')}>
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </label>
            <label className="task-form-date">
              <span className="task-form-date-label">Ends on</span>
              <select className="form-input" value={config.endDay} onChange={setNum('endDay')}>
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </label>
          </div>
          {shown && (
            <div className="sprint-cadence-preview">
              Next sprint slot: <strong>{fmtDay(shown.startDate)} ({WEEKDAYS[config.startDay]})</strong> → <strong>{fmtDay(shown.endDate, true)} ({WEEKDAYS[config.endDay]})</strong>
            </div>
          )}
          <label className="sprint-check">
            <input type="checkbox" checked={config.autoRollover} onChange={e => setConfig(c => ({ ...c, autoRollover: e.target.checked }))} />
            <span><strong>Auto-close on the last day.</strong> At the end of the sprint's last day ({WEEKDAYS[config.endDay]}), the active sprint closes and its unfinished stories move to the next sprint.</span>
          </label>
          <label className="sprint-check">
            <input type="checkbox" checked={config.alwaysCreateNext} onChange={e => setConfig(c => ({ ...c, alwaysCreateNext: e.target.checked }))} />
            <span><strong>Always open the next sprint.</strong> Closing a sprint creates the next one on this cadence even when nothing carries over. Off: it is only created when there are unfinished stories to move.</span>
          </label>
          <label className="sprint-check">
            <input type="checkbox" checked={config.autoStart} onChange={e => setConfig(c => ({ ...c, autoStart: e.target.checked }))} />
            <span><strong>Auto-start on start date.</strong> A planned sprint starts by itself on its start day ({WEEKDAYS[config.startDay]}) when no sprint is active — including the one opened when a sprint is completed early.</span>
          </label>
          <label className="sprint-check">
            <input type="checkbox" checked={config.earlyComplete} onChange={e => setConfig(c => ({ ...c, earlyComplete: e.target.checked }))} />
            <span><strong>Allow completing early.</strong> Off: "Complete sprint" appears on the sprint's last day. On: it can be completed any day.</span>
          </label>
          <div className="sprint-settings-section">
            <div className="task-side-heading">Sprint board columns</div>
            <p className="task-form-hint">Untick a status to leave its column off the sprint board. It is only a view: the status can still be set. A hidden column of open work shows again while a sprint story is in it; hidden Done and Obsolete stay hidden (they still count in the progress numbers). To add, rename or delete a column, use Board columns in the board's own settings menu (super admin).</p>
            <div className="sprint-col-picks">
              {boardCols.map(c => {
                const shownCol = !hiddenSet.has(c.status)
                return (
                  <label key={c.status} className="sprint-col-pick">
                    <input type="checkbox" checked={shownCol} disabled={shownCol && visibleCount <= 1} onChange={() => toggleCol(c.status)} />
                    <span className="kanban-column-dot" style={{ background: c.color }} />
                    <span>{c.label}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <div className="sprint-modal-actions">
            <button className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={() => run()} disabled={busy}>{busy ? 'Saving…' : 'Save settings'}</button>
          </div>
        </>
      )}
    </Modal>
  )
}
