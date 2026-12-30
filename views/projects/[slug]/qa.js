import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useRouter } from '../../../lib/router-compat'
import Nav from '../../../components/Nav'
import PersonLink from '../../../components/PersonLink'
import PageHeader from '../../../components/PageHeader'
import TaskPeekModal from '../../../components/TaskPeekModal'
import { apiFetch } from '../../../lib/api-fetch'
import { QA_SORTS } from '../../../lib/qa-filter'
import { onSync } from '../../../lib/submit-queue'
import { USER_STORY_PARTS } from '../../../lib/user-story'

// The QA board (lib/qa-store.js). One list per tab, one URL each (`?tab=`):
//   review  — stories a dev moved to QA Review, oldest first
//   tasks   — tasks (sub-tasks) in In review: a teammate's check. View only, no verdicts
//   devPassed — still in QA Review but passed on the dev environment; awaiting Pass QA
//   rework  — stories QA sent back; they sit in the current sprint's Rework column
//   passed  — passed in the last 14 days
// Everyone who can see tasks sees the board; the Pass / Dev pass / Send back buttons need
// qa:review (QA, team lead, manager, admin by default). The server re-checks all of it.
// Dev pass = passed on the development environment: the story stays in QA Review but
// moves to the Dev passed tab, where it waits for the final Pass QA.
// "Open card" opens the shared task card (TaskPeekModal) with the verdict buttons in
// its footer.
const TABS = [
  { key: 'review', label: 'Waiting for QA' },
  { key: 'tasks', label: 'Tasks in review' },
  { key: 'rework', label: 'Sent back' },
  { key: 'devPassed', label: 'Dev passed' },
  { key: 'passed', label: 'Passed' },
]

// Sort options (`?sort=`) — the sorting itself runs on the server (lib/qa-filter.js).
const SORTS = QA_SORTS
const PAGE = 50 // cards per page; *Show more* fetches the next page

function ago(iso) {
  const t = Date.parse(iso || '')
  if (!t) return ''
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

function QaCard({ item, slug, tab, prefix, canReview, currentUser, onDone, onChanged }) {
  const [mode, setMode] = useState(null) // null | 'rework'
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const id = item.seq != null ? (prefix ? `${prefix}-${item.seq}` : `#${item.seq}`) : (item.number ? `#${item.number}` : '')
  const openSubs = item.subtasks.total - item.subtasks.done
  const rounds = Number(item.qa?.rounds) || 0
  const mine = !!currentUser?.name && item.assignees.includes(currentUser.name)
  const us = item.userStory
  const lastRework = [...(item.qa?.log || [])].reverse().find(l => l.verdict === 'rework')
  const waiting = tab === 'review' || tab === 'devPassed' // still in QA Review — verdicts allowed

  async function send(verdict, allowUnmet = false) {
    setBusy(true); setError('')
    try {
      const res = await apiFetch(`/api/projects/${slug}/qa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: item.id, version: item.version, verdict, note: verdict === 'rework' ? note : '', allowUnmet }),
      })
      const d = await res.json().catch(() => ({}))
      if (res.status === 409 && d.code === 'UNMET') {
        const list = (d.unmet || []).map(t => `  • ${t}`).join('\n')
        if (confirm(`${d.error}\n\n${list}\n\nPass it anyway?`)) return send(verdict, true)
        return
      }
      if (!res.ok) { setError(d.error || 'Could not save the verdict.'); if (res.status === 409) onDone(null); return }
      setMode(null); setNote(''); setOpen(false)
      onDone({ verdict, title: item.title, ...d })
    } finally {
      setBusy(false)
    }
  }

  const closeModal = useCallback(() => setOpen(false), [])

  function pass() {
    if (openSubs > 0 && !confirm(`${openSubs} task${openSubs === 1 ? ' is' : 's are'} still open. Passing closes ${openSubs === 1 ? 'it' : 'them'} as Done. Continue?`)) return
    send('pass')
  }

  const canVerdict = waiting && canReview
  const blockedOwn = mine && !currentUser?.isLead && !currentUser?.isAdmin
  const devPassed = item.qa?.devPass
  const actions = canVerdict && mode === 'rework' ? (
    <div className="qa-card-rework" data-esc-own>
      <textarea
        className="form-input"
        rows={3}
        autoFocus
        maxLength={1000}
        placeholder="What needs reworking? The dev sees this on the card and in their notifications."
        value={note}
        onChange={e => setNote(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setMode(null) } }}
      />
      <div className="qa-card-actions">
        <button className="btn-ghost" onClick={() => setMode(null)} disabled={busy}>Cancel</button>
        <button className="btn-primary qa-btn-rework" onClick={() => send('rework')} disabled={busy || note.trim().length < 3}>
          {busy ? 'Sending…' : 'Send back for rework'}
        </button>
      </div>
    </div>
  ) : (canVerdict || !open) && (
    <div className="qa-card-actions">
      {canVerdict && blockedOwn && <span className="qa-card-own">You're on this story — someone else passes it.</span>}
      {!open && <button className="btn-ghost" onClick={() => setOpen(true)}>Open card</button>}
      {canVerdict && <button className="btn-ghost" onClick={() => setMode('rework')} disabled={busy}>Send back…</button>}
      {canVerdict && !devPassed && (
        <button
          className="btn-ghost"
          onClick={() => send('dev-pass')}
          disabled={busy || blockedOwn}
          title={blockedOwn ? 'You are on this story — someone else has to pass it' : 'Passed on the development environment — stays here for the final QA pass'}
        >Dev pass</button>
      )}
      {canVerdict && (
        <button
          className="btn-primary"
          onClick={pass}
          disabled={busy || blockedOwn}
          title={blockedOwn ? 'You are on this story — someone else has to pass it' : undefined}
        >{busy ? 'Saving…' : 'Pass QA'}</button>
      )}
    </div>
  )

  return (
    <article className={`qa-card qa-card--${tab}`}>
      <header className="qa-card-head">
        <div className="qa-card-title">
          {id && <span className="qa-card-id">{id}</span>}
          <button type="button" className="qa-card-name" onClick={() => setOpen(true)}>{item.title}</button>
        </div>
        <div className="qa-card-chips">
          {item.qa?.devPass && <span className="qa-chip qa-chip--devpass" title={`Passed on the dev environment by ${item.qa.devPass.by} · ${ago(item.qa.devPass.at)}`}>Passed on dev</span>}
          {rounds > 0 && <span className="qa-chip qa-chip--round" title="Times sent back">Round {rounds + (waiting ? 1 : 0)}</span>}
          {item.points != null && <span className="qa-chip" title="Story points">{item.points} pts</span>}
          {item.priority && <span className={`qa-chip qa-chip--${item.priority}`}>{item.priority}</span>}
          {item.sprint && <span className="qa-chip qa-chip--sprint" title={`Sprint (${item.sprint.status})`}>{item.sprint.name}</span>}
        </div>
      </header>

      <div className="qa-card-meta">
        <span>{item.assignees.length ? item.assignees.map((n, i) => <span key={n}>{i > 0 && ', '}<PersonLink name={n} /></span>) : 'Unassigned'}</span>
        {waiting && item.qa?.submittedAt && <span>· handed over {ago(item.qa.submittedAt)}{item.qa.submittedBy ? <> by <PersonLink name={item.qa.submittedBy} /></> : ''}</span>}
        {tab === 'tasks' && item.updatedAt && <span>· updated {ago(item.updatedAt)}</span>}
        {tab === 'tasks' && item.hours != null && <span>· {item.hours}h</span>}
        {!waiting && item.qa?.at && <span>· {tab === 'passed' ? 'passed' : 'sent back'} {ago(item.qa.at)} by <PersonLink name={item.qa.by} /></span>}
        {(tab !== 'tasks' || item.subtasks.total > 0) && <span>· tasks {item.subtasks.done}/{item.subtasks.total}</span>}
      </div>
      {tab === 'tasks' && item.story && <div className="my-card-story" title={`Story: ${item.story.title}`}>↳ {item.story.title}</div>}

      {us && (
        <p className="qa-card-story">
          {USER_STORY_PARTS.filter(p => us[p.key]).map((p, i) => (
            <span key={p.key}>{i > 0 ? ', ' : ''}<strong>{p.label}</strong> {us[p.key]}</span>
          ))}
        </p>
      )}

      {item.acceptance.length > 0 ? (
        <div className="qa-card-ac">
          <div className="qa-card-ac-head">Acceptance criteria · {item.acceptanceMet}/{item.acceptanceTotal} met</div>
          <ul>
            {item.acceptance.map(a => (
              <li key={a.id} className={a.done ? 'is-met' : ''}>
                <span aria-hidden="true">{a.done ? '✓' : '○'}</span> {a.text}
              </li>
            ))}
          </ul>
        </div>
      ) : tab !== 'tasks' && (
        <div className="qa-card-ac qa-card-ac--none">No acceptance criteria written for this story.</div>
      )}

      {(tab === 'rework' || (waiting && lastRework)) && (tab === 'rework' ? item.qa?.note : lastRework?.note) && (
        <blockquote className="qa-card-note">
          <span>{tab === 'rework' ? 'Reason' : 'Last sent back'}:</span> {tab === 'rework' ? item.qa.note : lastRework.note}
        </blockquote>
      )}

      {error && <div className="kanban-col-error">{error}</div>}

      {!open && actions}
      {open && (
        <TaskPeekModal slug={slug} version={item.version || null} id={item.id} prefix={prefix} footer={actions} notice={error} onClose={closeModal} onChanged={onChanged} />
      )}
    </article>
  )
}

function taskId(item, prefix) {
  return item.seq != null ? (prefix ? `${prefix}-${item.seq}` : `#${item.seq}`) : (item.number ? `#${item.number}` : '')
}

export default function ProjectQa({ currentUser }) {
  const router = useRouter()
  const { slug, tab: tabParam, sort: sortParam } = router.query
  const tab = TABS.some(t => t.key === tabParam) ? tabParam : 'review'
  const sort = SORTS.some(s => s.key === sortParam) ? sortParam : ''
  const [project, setProject] = useState(null)
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [query, setQuery] = useState('')
  const [person, setPerson] = useState('')
  const [flash, setFlash] = useState('')
  // Search, person filter, sort and paging run on the server (lib/qa-filter.js): each
  // request returns one page of the current tab, plus counts and the people list.
  // Only the newest request may set data (typing fires several).
  const seqRef = useRef(0)
  const fetchPage = useCallback(async (cursor) => {
    if (!slug) return
    const mine = ++seqRef.current
    const params = new URLSearchParams({ tab, limit: String(PAGE) })
    if (query.trim()) params.set('q', query.trim())
    if (person) params.set('person', person)
    if (sort) params.set('sort', sort)
    if (cursor) params.set('cursor', cursor)
    try {
      const r = await apiFetch(`/api/projects/${slug}/qa?${params}`)
      if (mine !== seqRef.current) return
      if (r.status === 403) { setForbidden(true); return }
      if (!r.ok) { setError((await r.json().catch(() => ({}))).error || 'Could not load the QA board.'); return }
      const d = await r.json()
      if (mine !== seqRef.current) return
      setError('')
      setData(prev => (cursor && prev ? { ...d, items: [...prev.items, ...d.items] } : d))
    } catch { if (mine === seqRef.current) setError('Could not load the QA board.') }
  }, [slug, tab, query, person, sort])
  const load = useCallback(() => fetchPage(null), [fetchPage])
  useEffect(() => { const t = setTimeout(load, query ? 250 : 0); return () => clearTimeout(t) }, [load]) // eslint-disable-line react-hooks/exhaustive-deps
  // A card moved anywhere else (board, list, sprint) can enter or leave review.
  useEffect(() => onSync(item => { if (item.optimistic?.entity === 'task') load() }), [load])

  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(`/api/projects/${slug}?slim=1`).then(r => (r.ok ? r.json() : null)).then(p => { if (p) setProject(p) }).catch(() => {})
  }, [router.isReady, slug])

  function qaUrl(nextTab, nextSort) {
    const q = new URLSearchParams()
    if (nextTab !== 'review') q.set('tab', nextTab)
    if (nextSort) q.set('sort', nextSort)
    const s = q.toString()
    return `/projects/${slug}/qa${s ? `?${s}` : ''}`
  }
  function go(next) { router.push(qaUrl(next, sort)) }
  function setSort(next) { router.replace(qaUrl(tab, next)) }

  function onDone(result) {
    load()
    if (!result) return
    if (result.verdict === 'dev-pass') {
      setFlash(`Passed “${result.title}” on dev — it is under Dev passed now, waiting for the final QA pass. The people on it were notified.`)
    } else if (result.verdict === 'pass') {
      setFlash(`Passed “${result.title}” — now Done${result.closedSubtasks ? `, ${result.closedSubtasks} open task${result.closedSubtasks === 1 ? '' : 's'} closed` : ''}.`)
    } else {
      const where = result.sprint
        ? `${result.movedToSprint ? 'moved to' : 'in'} the Rework column of ${result.sprint.name}`
        : `in Rework (${result.sprintNote || 'no open sprint'})`
      setFlash(`Sent “${result.title}” back — ${where}. The people on it were notified.`)
    }
  }

  const tabCount = data?.counts?.[tab] || 0 // the whole tab, before search / person filter
  const people = data?.people || []
  useEffect(() => { if (person && data && !people.includes(person)) setPerson('') }, [people, person, data])
  const shown = data?.tab === tab ? data.items : []

  return (
    <>
      <Nav projectName={project?.name || ''} />
      <main className="page page--full">
        <PageHeader
          title="QA Review"
          subtitle="Stories handed to QA. Dev pass = passed on the dev environment · Pass QA = Done · Send back = Rework in the current sprint."
        />

        <div className="epic-filters" role="tablist" aria-label="QA queue">
          {TABS.map(t => (
            <button key={t.key} role="tab" aria-selected={tab === t.key} className={`epic-filter${tab === t.key ? ' is-on' : ''}`} onClick={() => go(t.key)}>
              {t.label}
              {data?.counts && <span className="epic-filter-count">{data.counts[t.key] || 0}</span>}
            </button>
          ))}
        </div>

        {forbidden && <div className="section-card epic-empty">You don't have access to tasks in this project.</div>}
        {error && <div className="kanban-col-error">{error}</div>}
        {flash && (
          <div className="qa-flash" role="status">
            {flash}
            <button className="qa-flash-close" onClick={() => setFlash('')} aria-label="Dismiss">✕</button>
          </div>
        )}
        {data && !data.hasReviewColumn && (
          <div className="qa-warning">This project's board has no <strong>In Review</strong> column, so nothing can be handed to QA. A superadmin can add a column with the key <code>in-review</code> under Tasks → Board → columns.</div>
        )}
        {data && !data.canReview && (tab === 'review' || tab === 'devPassed') && (
          <div className="qa-hint">You can follow the queue. Verdicts are given by QA, team leads, managers and admins.</div>
        )}

        {data && tab === 'tasks' && (
          <div className="qa-hint">Tasks being checked before they are done. Pass and Send back are on the story, once all its tasks are finished and it is handed to QA.</div>
        )}

        {!data && !forbidden && !error && <span className="skeleton sprint-skeleton" />}

        {data && (
          <>
            {(tabCount > 0) && (
              <div className="qa-toolbar">
                <input className="form-input" type="search" placeholder={tab === 'tasks' ? 'Search tasks or stories…' : 'Search stories…'} value={query} onChange={e => setQuery(e.target.value)} aria-label="Search the QA board" />
                {people.length > 0 && (
                  <select className="form-input" value={person} onChange={e => setPerson(e.target.value)} aria-label="Filter by person">
                    <option value="">Everyone</option>
                    {people.map(p => <option key={p} value={p}>{p}</option>)}
                  </select>
                )}
                <label className="qa-sort">
                  <span>Sort by</span>
                  <select className="form-input" value={sort} onChange={e => setSort(e.target.value)} aria-label="Sort by">
                    {SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </select>
                </label>
              </div>
            )}
            {shown.length === 0 ? (
              <div className="section-card epic-empty">
                {tabCount
                  ? 'Nothing matches that filter.'
                  : tab === 'review' ? 'Nothing is waiting for QA. A story shows up here when it is moved to QA Review.'
                    : tab === 'tasks' ? 'No task is in review. A task shows up here when someone sets it to In review.'
                    : tab === 'devPassed' ? 'Nothing has passed on the dev environment yet. Dev pass a story under Waiting for QA and it moves here.'
                    : tab === 'rework' ? 'Nothing has been sent back.'
                      : 'Nothing passed QA in the last 14 days.'}
              </div>
            ) : (
              <div className="qa-list">
                {shown.map(item => (
                  <QaCard
                    key={`${item.version || ''}:${item.id}`}
                    item={item}
                    slug={slug}
                    tab={tab}
                    prefix={project?.taskPrefix || ''}
                    canReview={!!data.canReview}
                    currentUser={currentUser}
                    onDone={onDone}
                    onChanged={load}
                  />
                ))}
                {data.nextCursor && (
                  <button className="btn-ghost" onClick={() => fetchPage(data.nextCursor)}>Show more ({data.total - shown.length} left)</button>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </>
  )
}
