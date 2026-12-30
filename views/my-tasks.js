import { useState, useEffect, useMemo, useCallback, useRef, useId, memo } from 'react'
import { phaseOf } from '../lib/task-phase'
import Link from 'next/link'
import { useRouter } from '../lib/router-compat'
import Nav from '../components/Nav'
import PageHeader from '../components/PageHeader'
import PersonLink from '../components/PersonLink'
import { apiFetch } from '../lib/api-fetch'
import { onSync } from '../lib/submit-queue'
import { DEFAULT_COLUMNS } from '../lib/kanban-columns'
import { taskStatusLabel } from '../lib/subtask-status'
import { useTaskPeek, usePeekOpen, peekClick, PeekContext } from '../components/TaskPeekModal'
import AddTaskModal from '../components/AddTaskModal'
import { roleLabel } from '../lib/roles'
import dynamic from 'next/dynamic'

// Board layout (`?layout=board`) — loaded only when picked.
const MyTasksBoard = dynamic(() => import('../components/MyTasksBoard'), { ssr: false, loading: () => <div className="section-card epic-empty">Loading…</div> })

// My tasks — everything assigned to the signed-in account, across every project it can
// see (GET /api/my-tasks). Open work is grouped by when it is due; Done shows the last
// 30 days. A row opens the task in its project. Tabs split open work by phase
// (`phaseOf`): In progress (default), To do, In review, plus Done and All open.
//
// Layout (`?layout=board`): the same tasks as a board — To do / In progress / In review /
// Done columns (components/MyTasksBoard.js); drag a card to change its status. The status
// tabs are the columns there, so they hide; search and filters still apply.
//
// My team (`?view=team`, shown to anyone with people reporting to them — lib/team.js):
// the same lists for the whole team, grouped by person, limited to projects the lead
// can see. Managers get every team, with a Team filter. The server decides who is on it.
// Status views. In progress is the default: what you are working on now. Statuses are
// per project (custom columns), so anything open that is not waiting to start or waiting
// on review counts as in progress — Blocked and Rework included, they still need you.
const TABS = [
  { key: 'progress', label: 'In progress' },
  { key: 'todo', label: 'To do' },
  { key: 'review', label: 'In review' },
  { key: 'done', label: 'Done' },
  { key: 'open', label: 'All open' },
]
const TAB_KEYS = TABS.map(t => t.key)
const EMPTY = {
  progress: 'Nothing in progress.',
  todo: 'Nothing waiting to start.',
  review: 'Nothing waiting on review.',
  open: 'Nothing open.',
}
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const PRIORITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }

function dayStart(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime() }
function parseDue(v) { if (!v) return null; const t = Date.parse(String(v).length === 10 ? `${v}T00:00:00` : v); return Number.isNaN(t) ? null : dayStart(t) }

function bucketOf(item, today) {
  const due = parseDue(item.dueDate)
  if (due == null) return 'none'
  if (due < today) return 'overdue'
  if (due === today) return 'today'
  if (due <= today + 7 * 86400000) return 'week'
  return 'later'
}
const BUCKETS = [
  { key: 'overdue', label: 'Overdue' },
  { key: 'today', label: 'Due today' },
  { key: 'week', label: 'Next 7 days' },
  { key: 'later', label: 'Later' },
  { key: 'none', label: 'No due date' },
]

function shortDate(v) {
  const t = parseDue(v)
  if (t == null) return ''
  const d = new Date(t)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
}

export function taskHref(item) {
  return `/projects/${item.project}/tasks?${item.version ? `version=${encodeURIComponent(item.version)}&` : ''}task=${encodeURIComponent(item.id)}`
}

// memo: a list re-renders on every keystroke in the search box; unchanged rows skip.
// as: the element (a story row heading its sub-task drawer is a div inside the drawer's li).
// nested: a sub-task row inside its story's drawer — the "↳ in story" line is the drawer itself.
export const Row = memo(function Row({ item, project, today, as: Tag = 'li', nested = false }) {
  const openTask = usePeekOpen()
  const cols = project?.columns || DEFAULT_COLUMNS
  const col = cols.find(c => c.status === item.status)
  const id = item.seq != null ? (project?.prefix ? `${project.prefix}-${item.seq}` : `#${item.seq}`) : ''
  const due = parseDue(item.dueDate)
  const tone = item.status === 'done' || due == null ? '' : due < today ? ' my-due--late' : due <= today + 2 * 86400000 ? ' my-due--soon' : ''
  return (
    <Tag className={`my-row${item.status === 'done' ? ' my-row--done' : ''}${item.isStory ? '' : ' my-row--sub'}`}>
      <span className="my-status" style={{ '--status-color': col?.color || '#94a3b8' }}>{taskStatusLabel(item.status, !item.isStory, project?.columns || DEFAULT_COLUMNS)}</span>
      <div className="my-main">
        <Link prefetch={false} href={taskHref(item)} className="my-title" onClick={peekClick(openTask, { slug: item.project, version: item.version, id: item.id, prefix: project?.prefix })}>
          {/* Story or sub-task, at a glance (same badge as the board's card modal). */}
          <span className={`task-kind task-kind--${item.isStory ? 'story' : 'sub'}`}>{item.isStory ? 'Story' : 'Task'}</span>
          {id && <span className="my-id">{id}</span>}
          <span className="my-title-text">{item.title}</span>
        </Link>
        <div className="my-meta">
          {item.story && !nested && <span className="my-story" title={`Parent story: ${item.story.title}`}>↳ in <strong>{item.story.title}</strong></span>}
          <span className="my-project">{project?.name || item.project}</span>
          {item.version && <span className="my-version">v{item.version}</span>}
          {item.qaNote && <span className="my-qa-note" title={item.qaNote}>↩ QA: {item.qaNote}</span>}
        </div>
      </div>
      <span className={`my-priority my-priority--${item.priority || 'none'}`}>{PRIORITY_LABEL[item.priority] || ''}</span>
      <span className="my-pts">{item.hours != null ? `${item.hours}h` : item.points != null ? `${item.points} pt${item.points === 1 ? '' : 's'}` : ''}</span>
      <span className={`my-due${tone}`}>{shortDate(item.dueDate)}</span>
    </Tag>
  )
})

const rowKey = i => `${i.project}:${i.version || ''}:${i.id}`

// Sub-tasks folded under their story, in list order (a story sits where its first
// task falls). → [{ key, item (the story row, if it is in the list), ref (story
// id/title/seq from a sub-task row), project, version, subs }]. A story without
// sub-tasks here, or a sub-task whose story is unknown, is a plain row (subs empty).
function clusterByStory(items) {
  const out = []
  const byKey = new Map()
  for (const i of items) {
    const sid = i.isStory ? i.id : i.story?.id
    if (!sid) { out.push({ key: rowKey(i), item: i, ref: null, subs: [] }); continue }
    const k = `${i.project}:${i.version || ''}:${sid}`
    let c = byKey.get(k)
    if (!c) { c = { key: k, item: null, ref: null, project: i.project, version: i.version, subs: [] }; byKey.set(k, c); out.push(c) }
    if (i.isStory) c.item = i
    else { c.subs.push(i); if (!c.ref) c.ref = i.story }
  }
  return out
}

// A story with its sub-tasks in a drawer: the story row (or, when the story itself is
// not in this list, a heading naming it), then a strip with the count that
// opens the rows (count only). The page keeps one drawer open at a time, like the boards.
const StoryCluster = memo(function StoryCluster({ c, project, today, open, toggleKey, onToggle }) {
  const openTask = usePeekOpen()
  const bodyId = useId()
  if (!c.subs.length) return <Row item={c.item} project={project} today={today} />
  // Only the sub-tasks in this list (this tab, this person) — no progress bar: an open
  // tab never holds done ones, so it would always read 0.
  const total = c.subs.length
  const ref = c.ref
  const refId = ref?.seq != null ? (project?.prefix ? `${project.prefix}-${ref.seq}` : `#${ref.seq}`) : ''
  return (
    <li className={`my-cluster${open ? ' is-open' : ''}`}>
      {c.item ? <Row item={c.item} project={project} today={today} as="div" /> : (
        <div className="my-row my-row--ref">
          <span aria-hidden="true" />
          <div className="my-main">
            <Link prefetch={false} href={taskHref({ project: c.project, version: c.version, id: ref.id })} className="my-title" onClick={peekClick(openTask, { slug: c.project, version: c.version, id: ref.id, prefix: project?.prefix })}>
              <span className="task-kind task-kind--story">Story</span>
              {refId && <span className="my-id">{refId}</span>}
              <span className="my-title-text">{ref.title}</span>
            </Link>
            <div className="my-meta">
              <span className="my-project">{project?.name || c.project}</span>
              {c.version && <span className="my-version">v{c.version}</span>}
            </div>
          </div>
        </div>
      )}
      <button
        type="button"
        className="my-subs-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onToggle(toggleKey)}
        title={open ? 'Hide tasks' : 'Show tasks'}
      >
        <svg className="subtask-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="subtask-drawer-label">{total} task{total === 1 ? '' : 's'}</span>
      </button>
      {open && (
        <ul id={bodyId} className="my-subs">
          {c.subs.map(s => <Row key={rowKey(s)} item={s} project={project} today={today} nested />)}
        </ul>
      )}
    </li>
  )
})

// name → the items that person is on (an item shared by two people is in both lists).
function groupByAssignee(items) {
  const out = new Map()
  for (const i of items) for (const a of i.assignees) {
    const l = out.get(a)
    if (l) l.push(i); else out.set(a, [i])
  }
  return out
}

// Long groups render this many rows, then "Show more" — the team view and All open
// can hold hundreds, and every row is DOM the browser has to lay out.
const PAGE = 50

// Team progress (My team view): one row per person — what they are on now, what waits,
// what finished this week — plus a plain-text update to paste into chat or email.
// Computed on the server (/api/my-tasks?mode=page → summary), following the Team and
// Project filters; a task shared by two people counts for both of them, once in the total.
function progressText(rows, total, today) {
  const date = new Date(today).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  const list = (l, mark) => l.titles.map(t => `   ${mark} ${t}`).concat(l.count > l.titles.length ? [`   … and ${l.count - l.titles.length} more`] : [])
  const out = [
    `Team update — ${date}`,
    `Done this week: ${total.done7} · In progress: ${total.progress} · In review: ${total.review} · Blocked: ${total.blocked} · Overdue: ${total.overdue}`,
  ]
  for (const r of rows) {
    const s = r.stats
    out.push('', `${r.member.name} — done ${s.done7} this week, ${s.progress} in progress${s.blocked ? ` (${s.blocked} blocked)` : ''}${s.overdue ? `, ${s.overdue} overdue` : ''}`)
    out.push(...list(r.doneWeek, '✓'), ...list(r.active, '→'), ...list(r.blocked, '⚠'))
    if (!r.doneWeek.count && !r.active.count && !r.blocked.count) out.push('   Nothing in progress')
  }
  return out.join('\n')
}

function TeamProgress({ summary, today, person, onPerson }) {
  const [copied, setCopied] = useState(false)
  const rows = summary?.rows || []
  const total = summary?.total || {}
  async function copy() {
    try { await navigator.clipboard.writeText(progressText(rows, total, today)); setCopied(true); setTimeout(() => setCopied(false), 2000) } catch { alert('Could not copy — your browser blocked the clipboard.') }
  }
  // Zeros fade so the numbers that need a look stand out.
  const num = (v, tone) => <td className={!v ? 'team-num--zero' : tone || ''}>{v}</td>
  return (
    <section className="my-progress">
      <div className="my-progress-head">
        <h2 className="my-group-head">Team progress<span className="my-group-count">{rows.length} {rows.length === 1 ? 'person' : 'people'}</span></h2>
        <button type="button" className="btn-ghost btn-sm" onClick={copy} aria-live="polite" title="Copy a plain-text team update to paste into chat or email">{copied ? 'Copied ✓' : 'Copy update'}</button>
      </div>
      <div className="ins-card team-table-card">
        <table className="team-table my-progress-table">
          <thead>
            <tr><th scope="col">Person</th><th>In progress</th><th>To do</th><th>In review</th><th>Blocked</th><th>Overdue</th><th>Done (7d)</th><th>Done (30d)</th></tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.member.name} className={person === r.member.name ? 'is-on' : ''} tabIndex={0}
                onClick={() => onPerson(person === r.member.name ? '' : r.member.name)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPerson(person === r.member.name ? '' : r.member.name) } }}
                title={person === r.member.name ? 'Show everyone' : `Show only ${r.member.name}`}>
                <td><PersonLink name={r.member.name} className="my-person-name" /><span className="team-cell-sub"> {roleLabel(r.member.role)}</span></td>
                {num(r.stats.progress)}{num(r.stats.todo)}{num(r.stats.review)}
                {num(r.stats.blocked, 'team-num--warn')}{num(r.stats.overdue, 'team-num--late')}
                {num(r.stats.done7)}{num(r.stats.done30)}
              </tr>
            ))}
          </tbody>
          {rows.length > 1 && (
            <tfoot>
              <tr><td>Team</td>{num(total.progress)}{num(total.todo)}{num(total.review)}{num(total.blocked, 'team-num--warn')}{num(total.overdue, 'team-num--late')}{num(total.done7)}{num(total.done30)}</tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  )
}

const byDue = (a, b) =>
  (parseDue(a.dueDate) ?? Infinity) - (parseDue(b.dueDate) ?? Infinity) ||
  (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
  a.title.localeCompare(b.title)

export default function MyTasks({ currentUser }) {
  const router = useRouter()
  const tab = TAB_KEYS.includes(router.query.tab) ? router.query.tab : 'progress'
  const view = router.query.view === 'team' ? 'team' : 'mine'
  const board = router.query.layout === 'board'
  const [loaded, setData] = useState(null)
  // A reply for the other view or tab (in flight when it switched) is never shown:
  // until the right one arrives, the page says Loading.
  const wantTab = board ? 'board' : tab
  const data = loaded && loaded.view === view && loaded.tab === wantTab ? loaded : null
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  // The picked filters. What applies is derived below (`project`, `person`): a pick that
  // the current view cannot offer — a project only the team works in, a person while
  // on "Mine" — is ignored rather than silently emptying the list behind a hidden
  // dropdown.
  const [projectPick, setProject] = useState('')
  const [personPick, setPerson] = useState('')
  const [lead, setLead] = useState('')
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState('') // flash after "Add task"

  // Typing is debounced; the search runs on the server.
  const [dq, setDq] = useState('')
  useEffect(() => { const t = setTimeout(() => setDq(q.trim()), 250); return () => clearTimeout(t) }, [q])

  // Every filter is applied on the server (/api/my-tasks?mode=page): the page gets the
  // current tab's tasks, the counts, the alerts and the team summary — nothing to
  // filter here. Only the newest request may set the page: switching Mine ↔ My team or
  // tabs quickly must not let a slow earlier reply land last.
  const seq = useRef(0)
  const filterKey = JSON.stringify([projectPick, personPick, lead])
  const load = useCallback(async () => {
    const mine = ++seq.current
    const [pp, pe, ld] = JSON.parse(filterKey)
    const d0 = new Date()
    const today = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`
    const params = new URLSearchParams({ mode: 'page', tab: wantTab, today })
    if (view === 'team') params.set('view', 'team')
    if (dq) params.set('q', dq)
    if (pp) params.set('project', pp)
    if (view === 'team' && pe) params.set('person', pe)
    if (view === 'team' && ld) params.set('lead', ld)
    try {
      const res = await apiFetch(`/api/my-tasks?${params}`)
      const d = await res.json().catch(() => ({}))
      if (mine !== seq.current) return
      if (!res.ok) { setError(d.error || 'Could not load tasks.'); return }
      setError(''); setData(d)
    } catch {
      if (mine === seq.current) setError('Could not load tasks.')
    }
  }, [view, wantTab, dq, filterKey])
  // Keyed on the name, not the object: a fresh currentUser object for the same person
  // must not blank and refetch the page.
  const me = currentUser?.name
  useEffect(() => { if (me) load() }, [me, load])
  // A burst of background saves (a drag, a status change cascading) reloads once.
  useEffect(() => {
    let t
    const off = onSync(() => { clearTimeout(t); t = setTimeout(load, 400) })
    return () => { clearTimeout(t); off() }
  }, [load])
  const [peek, openTask] = useTaskPeek(load)
  // Teams page links here with ?lead= / ?person= preselected.
  useEffect(() => {
    setLead(typeof router.query.lead === 'string' ? router.query.lead : '')
    setPerson(typeof router.query.person === 'string' ? router.query.person : '')
  }, [view, router.query.lead, router.query.person])
  // Each view starts unfiltered by project.
  useEffect(() => { setProject('') }, [view])

  const projects = useMemo(() => new Map((data?.projects || []).map(p => [p.slug, p])), [data])
  const team = data?.team || []
  const project = projectPick && projects.has(projectPick) ? projectPick : ''
  const person = view === 'team' && personPick && team.some(m => m.name === personPick) ? personPick : ''
  const today = dayStart(Date.now())
  const isTeam = view === 'team' && data?.view === 'team'
  // Managers see every team (lib/team.js) — let them narrow to one lead's team.
  const leads = useMemo(() => [...new Set(team.map(m => m.lead).filter(Boolean))].sort(), [team])
  const inTeam = m => !lead || m.lead === lead || m.name === lead

  const items = useMemo(() => (board ? [] : data?.items || []), [data, board])
  const boardOpen = useMemo(() => (board ? data?.open || [] : []), [board, data])
  const boardDone = useMemo(() => (board ? data?.done || [] : []), [board, data])

  const groups = useMemo(() => {
    if (isTeam) {
      // One section per team member — a task shared by two of them shows under both.
      // Members with nothing open still get a section, so the lead sees who is free.
      const members = team.filter(m => (!person || m.name === person) && inTeam(m))
      const byPerson = groupByAssignee(items)
      return members.map(m => {
        const mine = [...(byPerson.get(m.name) || [])]
        if (tab !== 'done') mine.sort(byDue)
        return {
          key: `p:${m.name}`, member: m, items: mine, clusters: clusterByStory(mine),
          overdue: tab !== 'done' ? mine.filter(i => bucketOf(i, today) === 'overdue').length : 0,
        }
      }).filter(g => g.items.length || (!dq && !project && (tab === 'progress' || tab === 'open')))
    }
    if (tab === 'done') return [{ key: 'done', label: `Done in the last ${data?.doneDays || 30} days`, items, clusters: clusterByStory(items) }]
    const sorted = [...items].sort(byDue)
    return BUCKETS.map(b => {
      const mine = sorted.filter(i => bucketOf(i, today) === b.key)
      return { ...b, items: mine, clusters: clusterByStory(mine) }
    }).filter(g => g.items.length)
  }, [items, tab, today, data, isTeam, team, person, dq, project, lead]) // eslint-disable-line react-hooks/exhaustive-deps

  const counts = data?.counts || null
  const overdue = data?.alerts?.overdue || 0
  const rework = data?.alerts?.rework || 0
  // Groups showing all their rows ("Show more" pressed); reset when the view changes.
  const [expanded, setExpanded] = useState(() => new Set())
  // The one story whose sub-task drawer is open (`groupKey|storyKey`); opening another closes it.
  const [openStory, setOpenStory] = useState('')
  const toggleStory = useCallback(k => setOpenStory(cur => (cur === k ? '' : k)), [])
  useEffect(() => { setExpanded(new Set()); setOpenStory('') }, [view, tab, dq, project, person, lead])
  const hasTeam = team.length > 0

  function go(next) {
    const qs = new URLSearchParams()
    if ((next.view ?? view) === 'team') qs.set('view', 'team')
    if (next.board ?? board) qs.set('layout', 'board')
    const t = next.tab ?? tab
    if (t !== 'progress') qs.set('tab', t)
    const s = qs.toString()
    const url = `/my-tasks${s ? `?${s}` : ''}`
    if (url === window.location.pathname + window.location.search) return
    // Not router.push: that re-fetches the page from the server (RSC) on every query
    // change, so on a slow or flaky connection a tab click looked dead — or never
    // landed. The native history API updates the URL and useSearchParams at once (the
    // App Router syncs with it), keeps Back/Forward working, and costs no request.
    window.history.pushState(null, '', url)
  }

  // My team with nobody on it: only the explanation, no empty tabs and filters.
  const noTeam = !!data && view === 'team' && !hasTeam
  // An alert chip jumps to the tab that lists those tasks; plain text where it can't
  // (board layout has no tabs, or that tab is already showing).
  const alertChip = (toTab, tone, text, hint) => (board || tab === toTab
    ? <span className={`my-alert ${tone}`}>{text}</span>
    : <button type="button" className={`my-alert my-alert--link ${tone}`} onClick={() => go({ tab: toTab })} title={hint}>{text}</button>)

  const viewSwitch = (hasTeam || view === 'team') && (
    <div className="my-view-switch" role="tablist" aria-label="Whose tasks">
      <button role="tab" aria-selected={view === 'mine'} className={view === 'mine' ? 'is-on' : ''} onClick={() => go({ view: 'mine' })}>Mine</button>
      <button role="tab" aria-selected={view === 'team'} className={view === 'team' ? 'is-on' : ''} onClick={() => go({ view: 'team' })}>
        My team{hasTeam && <span className="my-view-count">{team.length}</span>}
      </button>
    </div>
  )

  return (
    <PeekContext.Provider value={openTask}>
      <Nav />
      <main className="page page--full">
        <PageHeader
          title={view === 'team' ? 'My team' : 'My tasks'}
          subtitle={view === 'team'
            ? (currentUser?.role === 'manager'
              ? 'Every team\'s tasks, in the projects you can see.'
              : 'Tasks assigned to the people who report to you, in the projects you can see.')
            : 'Everything assigned to you, across all your projects.'}
          actions={<>{viewSwitch}<button className="btn-primary" onClick={() => setAdding(true)}>+ Add task</button></>}
        />

        {added && (
          <div className="qa-flash" role="status">
            {added}
            <button className="qa-flash-close" onClick={() => setAdded('')} aria-label="Dismiss">✕</button>
          </div>
        )}
        {adding && (
          <AddTaskModal
            currentUser={currentUser}
            defaultProject={project}
            onClose={() => setAdding(false)}
            onCreated={t => {
              setAdded(`Added “${t.title}”${(t.assignees || []).some(a => (typeof a === 'object' ? a?.name : a) === currentUser?.name) ? '' : ' — it is not assigned to you, so it won\'t show in this list'}.`)
              load()
            }}
          />
        )}

        {data && tab !== 'done' && !noTeam && (overdue > 0 || rework > 0) && (
          <div className="my-alerts">
            {overdue > 0 && alertChip('open', 'my-alert--late', `${overdue} overdue`, 'Show all open work — overdue tasks are listed first')}
            {rework > 0 && alertChip('progress', 'my-alert--rework', `${rework} sent back by QA`, 'Show work in progress — Rework counts as in progress')}
          </div>
        )}

        {isTeam && hasTeam && (
          <TeamProgress
            summary={data?.summary}
            today={today}
            person={person}
            onPerson={setPerson}
          />
        )}

        {!noTeam && <div className="my-toolbar">
          {board ? <span /> : <div className="epic-filters my-tabs" role="tablist" aria-label="Status">
            {TABS.map(t => (
              <button key={t.key} role="tab" aria-selected={tab === t.key} className={`epic-filter${tab === t.key ? ' is-on' : ''}`} onClick={() => go({ tab: t.key })}>
                {t.label}
                {counts && <span className="epic-filter-count">{counts[t.key]}</span>}
              </button>
            ))}
          </div>}
          <div className="my-filters">
            <div className="my-view-switch" role="tablist" aria-label="Layout">
              <button role="tab" aria-selected={!board} className={!board ? 'is-on' : ''} onClick={() => go({ board: false })}>List</button>
              <button role="tab" aria-selected={board} className={board ? 'is-on' : ''} onClick={() => go({ board: true })}>Board</button>
            </div>
            <input className="my-search" type="search" placeholder="Search tasks" value={q} onChange={e => setQ(e.target.value)} aria-label="Search tasks" />
            {isTeam && leads.length > 1 && (
              <select className="my-project-select" value={lead} onChange={e => { setLead(e.target.value); setPerson('') }} aria-label="Team">
                <option value="">All teams</option>
                {leads.map(l => <option key={l} value={l}>{l}'s team</option>)}
              </select>
            )}
            {isTeam && team.length > 1 && (
              <select className="my-project-select" value={person} onChange={e => setPerson(e.target.value)} aria-label="Person">
                <option value="">Everyone</option>
                {team.filter(inTeam).map(m => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            )}
            {(data?.projects || []).length > 1 && (
              <select className="my-project-select" value={project} onChange={e => setProject(e.target.value)} aria-label="Project">
                <option value="">All projects</option>
                {data.projects.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
              </select>
            )}
          </div>
        </div>}

        {error && (
          <div className="kanban-col-error my-error" role="alert">
            {error}
            <button type="button" className="btn-ghost btn-sm" onClick={() => { setError(''); load() }}>Try again</button>
          </div>
        )}
        {!data && !error && <div className="section-card epic-empty" role="status">Loading…</div>}
        {data && view === 'team' && !hasTeam && (
          <div className="section-card epic-empty">{currentUser?.role === 'manager' ? 'No teams are set up yet.' : 'Nobody reports to you yet.'} An admin or manager sets each person's team lead under Admin → Users.</div>
        )}
        {data && board && (view === 'mine' || hasTeam) && (
          <MyTasksBoard
            open={boardOpen}
            done={boardDone}
            projects={projects}
            today={today}
            currentUser={currentUser}
            showPeople={isTeam}
            phaseOf={phaseOf}
            byDue={byDue}
            dueOf={parseDue}
            onChanged={load}
          />
        )}
        {data && !board && (view === 'mine' || hasTeam) && groups.length === 0 && (
          <div className="section-card epic-empty">
            {q || project || person ? <>No tasks match. <button type="button" className="btn-ghost btn-sm" onClick={() => { setQ(''); setProject(''); setPerson(''); setLead('') }}>Clear filters</button></> : tab === 'done' ? 'Nothing finished recently.' : view === 'team' ? `Your team: ${EMPTY[tab].charAt(0).toLowerCase()}${EMPTY[tab].slice(1)}` : EMPTY[tab]}
            {/* Nothing here, but work elsewhere: one click to the tabs that have some. */}
            {!(q || project || person) && counts && TABS.some(t => t.key !== tab && t.key !== 'open' && counts[t.key] > 0) && (
              <div className="my-empty-jump">
                {TABS.filter(t => t.key !== tab && t.key !== 'open' && counts[t.key] > 0).map(t => (
                  <button key={t.key} type="button" className="btn-ghost btn-sm" onClick={() => go({ tab: t.key })}>{t.label} ({counts[t.key]})</button>
                ))}
              </div>
            )}
          </div>
        )}

        {!board && groups.map(g => (
          <section key={g.key} className={`my-group my-group--${g.member ? 'person' : g.key}`}>
            {g.member ? (
              <h2 className="my-group-head my-person-head">
                <span className="my-person-avatar" aria-hidden="true">{g.member.name.charAt(0).toUpperCase()}</span>
                <PersonLink name={g.member.name} className="my-person-name" />
                <span className="my-person-role">{roleLabel(g.member.role)}{!g.member.direct && g.member.lead ? <> · reports to <PersonLink name={g.member.lead} /></> : ''}</span>
                <span className="my-group-count">{g.items.length} {tab === 'open' ? 'open' : TABS.find(t => t.key === tab).label.toLowerCase()}</span>
                {g.overdue > 0 && <span className="my-person-late">{g.overdue} overdue</span>}
              </h2>
            ) : (
              <h2 className="my-group-head">{g.label}<span className="my-group-count">{g.items.length}</span></h2>
            )}
            {g.items.length > 0 ? (
              <>
                <ul className="my-list">
                  {(expanded.has(g.key) ? g.clusters : g.clusters.slice(0, PAGE)).map(c => {
                    const k = `${g.key}|${c.key}`
                    return <StoryCluster key={c.key} c={c} project={projects.get(c.project || c.item.project)} today={today} open={openStory === k} toggleKey={k} onToggle={toggleStory} />
                  })}
                </ul>
                {g.clusters.length > PAGE && !expanded.has(g.key) && (
                  <button type="button" className="btn-ghost btn-sm my-more" onClick={() => setExpanded(s => new Set(s).add(g.key))}>
                    Show {g.clusters.length - PAGE} more
                  </button>
                )}
              </>
            ) : (
              <div className="my-person-empty">{EMPTY[tab] || 'Nothing here.'}</div>
            )}
          </section>
        ))}
      </main>
      {peek}
    </PeekContext.Provider>
  )
}
