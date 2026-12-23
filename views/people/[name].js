import { useState, useEffect, useCallback, useMemo } from 'react'
import { useRouter } from '../../lib/router-compat'
import Nav from '../../components/Nav'
import PageHeader from '../../components/PageHeader'
import PersonLink from '../../components/PersonLink'
import { apiFetch } from '../../lib/api-fetch'
import { onSync } from '../../lib/submit-queue'
import { DEFAULT_COLUMNS, labelForStatus } from '../../lib/kanban-columns'
import { roleLabel } from '../../lib/roles'
import { Sparkline, StackBar, WeeklyBars } from '../../components/InsightsCharts'
import { useTaskPeek, PeekContext } from '../../components/TaskPeekModal'
import { Row } from '../my-tasks'

// A person's performance (/people/{name}, GET /api/people/{name}). Every name in the app
// links here through components/PersonLink.js. Who may open it is decided on the server
// (lib/team.js canViewPerson); numbers cover only the projects the viewer can see.
// `?project=<slug>` narrows to one project.

function Stat({ label, value, sub, tone, trend }) {
  return (
    <div className="ins-stat">
      <div className="ins-stat-label">
        {tone && <span className={`ins-stat-dot ins-stat-dot--${tone}`} aria-hidden="true" />}
        {label}
      </div>
      <div className="ins-stat-row">
        <div className="ins-stat-value">{value}</div>
        {trend}
      </div>
      {sub && <div className="ins-stat-sub">{sub}</div>}
    </div>
  )
}

function Card({ title, sub, children }) {
  return (
    <section className="ins-card">
      <div className="ins-card-head">
        <span className="ins-card-title">{title}{sub && <span className="ins-card-sub">{sub}</span>}</span>
      </div>
      <div className="ins-card-body">{children}</div>
    </section>
  )
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) : null)
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function decodeName(v) {
  if (typeof v !== 'string') return ''
  try { return decodeURIComponent(v) } catch { return v }
}

export default function Person({ currentUser }) {
  const router = useRouter()
  const name = decodeName(router.query.name)
  const project = typeof router.query.project === 'string' ? router.query.project : ''
  const days = ['7', '90'].includes(router.query.days) ? Number(router.query.days) : 30
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [tab, setTab] = useState('open')

  const load = useCallback(async () => {
    if (!name) return
    try {
      const q = new URLSearchParams()
      if (project) q.set('project', project)
      if (days !== 30) q.set('days', String(days))
      const res = await apiFetch(`/api/people/${encodeURIComponent(name)}${q.toString() ? `?${q}` : ''}`)
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setError(d.error || 'Could not load this person.'); setData(null); return }
      setError(''); setData(d)
    } catch {
      setError('Could not load this person.')
    }
  }, [name, project, days])
  useEffect(() => { if (currentUser) { setData(null); load() } }, [currentUser, load])
  useEffect(() => onSync(load), [load])
  const [peek, openTask] = useTaskPeek(load)

  const today = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() }, [])
  const projectBySlug = useMemo(() => new Map((data?.byProject || []).map(p => [p.slug, p])), [data])

  function go(slug, d) {
    const q = new URLSearchParams()
    if (slug) q.set('project', slug)
    if (d !== 30) q.set('days', String(d))
    router.push(`/people/${encodeURIComponent(name)}${q.toString() ? `?${q}` : ''}`)
  }
  const pickProject = slug => go(slug, days)
  const pickDays = d => go(project, d)

  const s = data?.stats
  const fp = s ? pct(s.firstPass30, s.passed30) : null
  const onTime = data ? pct(s.onTime30, s.dueDone30) : null
  const parts = s ? DEFAULT_COLUMNS
    .filter(c => s.byStatus[c.status])
    .map(c => ({ key: c.status, label: c.label, color: c.color, count: s.byStatus[c.status] }))
    .concat(Object.keys(s.byStatus).filter(k => !DEFAULT_COLUMNS.some(c => c.status === k))
      .map(k => ({ key: k, label: labelForStatus(k), color: '#94a3b8', count: s.byStatus[k] }))) : []
  const thisWeek = s ? s.weekly[s.weekly.length - 1] : 0
  const lastWeek = s ? s.weekly[s.weekly.length - 2] || 0 : 0
  const isMe = currentUser?.name === name
  const reviewed = data ? data.reviewed30.pass + data.reviewed30.rework : 0

  return (
    <PeekContext.Provider value={openTask}>
      <Nav />
      <main className="page page--full ins-page">
        <PageHeader
          title={name || 'Person'}
          subtitle={isMe ? 'Your work and how it is going, in the projects you can see.' : 'Their work and how it is going, in the projects you can see.'}
          actions={(
            <div className="person-actions">
              <span className="ins-people-days" role="tablist" aria-label="Window">
                {[7, 30, 90].map(d => (
                  <button key={d} role="tab" aria-selected={days === d} className={`epic-filter${days === d ? ' is-on' : ''}`} onClick={() => pickDays(d)}>{d}d</button>
                ))}
              </span>
              {data && data.projects.length > 1 && (
                <select className="form-input person-project" value={project} onChange={e => pickProject(e.target.value)} aria-label="Project">
                  <option value="">All projects</option>
                  {data.projects.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
                </select>
              )}
            </div>
          )}
        />

        {error && <div className="section-card epic-empty">{error}</div>}

        {!data && !error && (
          <div className="ins-top">{[0, 1, 2, 3, 4].map(i => <span key={i} className="skeleton ins-skel-stat" />)}</div>
        )}

        {data && (
          <>
            <div className="ins-top">
              <section className="ins-hero person-hero">
                <div className="person-hero-top">
                  <span className="my-person-avatar person-avatar" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
                  <div>
                    {/* The name is the page title; the card says who they are here. */}
                    <div className="person-role">{data.exists ? roleLabel(data.role) : 'Not a current account'}</div>
                    {data.lead && <div className="ins-stat-sub">Reports to <PersonLink name={data.lead} className="person-inline" /></div>}
                  </div>
                </div>
                {data.reports.length > 0 && (
                  <div className="person-reports">
                    <span className="ins-stat-sub">Leads</span>
                    {data.reports.map(r => <PersonLink key={r} name={r} className="person-chip" />)}
                  </div>
                )}
                {!data.exists && <div className="ins-stat-sub person-note">Tasks still name this person, but there is no account with this name.</div>}
              </section>
              <Stat label="Open" value={s.open} sub={`${s.openPoints} pts · ${s.inProgress} in progress`} />
              <Stat label="Overdue" value={s.overdue} tone={s.overdue ? 'red' : 'green'} sub={s.dueSoon ? `${s.dueSoon} more due this week` : 'Nothing else due this week'} />
              <Stat label={`Done (${days}d)`} value={s.done30} trend={<Sparkline values={s.weekly} label="Done per week" />} sub={`${s.points30} pts · ${thisWeek} this week, ${lastWeek} last`} />
              <Stat label={`On time (${days}d)`} value={onTime == null ? '—' : `${onTime}%`} tone={onTime == null ? null : onTime >= 80 ? 'green' : onTime >= 50 ? 'amber' : 'red'} sub={s.dueDone30 ? `${s.onTime30} of ${plural(s.dueDone30, 'task')} with a due date` : 'Nothing with a due date finished'} />
            </div>

            <div className="ins-layout">
              <div className="ins-col">
                <Card title="Throughput" sub={`tasks done per week, last ${data.weeks} weeks`}>
                  <WeeklyBars values={s.weekly} label={`Tasks done per week by ${name}`} />
                </Card>
                <Card title={tab === 'open' ? 'Open tasks' : `Done in the last ${days} days`}>
                  <div className="epic-filters person-tabs" role="tablist" aria-label="Tasks">
                    <button role="tab" aria-selected={tab === 'open'} className={`epic-filter${tab === 'open' ? ' is-on' : ''}`} onClick={() => setTab('open')}>Open<span className="epic-filter-count">{data.openTotal}</span></button>
                    <button role="tab" aria-selected={tab === 'done'} className={`epic-filter${tab === 'done' ? ' is-on' : ''}`} onClick={() => setTab('done')}>Done<span className="epic-filter-count">{data.done.length}</span></button>
                  </div>
                  {(tab === 'open' ? data.open : data.done).length === 0 ? (
                    <div className="empty-state-sm">{tab === 'open' ? 'Nothing open.' : `Nothing finished in the last ${days} days.`}</div>
                  ) : (
                    <ul className="my-list person-list">
                      {(tab === 'open' ? data.open : data.done).map(item => (
                        <Row key={`${item.project}:${item.version || ''}:${item.id}`} item={item} project={projectBySlug.get(item.project)} today={today} />
                      ))}
                    </ul>
                  )}
                  {tab === 'open' && data.openTotal > data.open.length && (
                    <div className="ins-stat-sub person-more">Showing the {data.open.length} due soonest of {data.openTotal}.</div>
                  )}
                </Card>
              </div>
              <div className="ins-col">
                <Card title="Quality & flow" sub={`last ${days} days`}>
                  <dl className="person-facts">
                    <div><dt>QA first pass</dt><dd>{fp == null ? '—' : `${fp}%`}<span>{s.passed30 ? `${s.firstPass30} of ${plural(s.passed30, 'story', 'stories')} passed first time` : 'No stories passed QA'}</span></dd></div>
                    <div><dt>Sent back by QA</dt><dd>{s.sentBack30}<span>{s.rework ? `${s.rework} in Rework now` : 'Nothing in Rework now'}</span></dd></div>
                    <div><dt>Typical time to finish</dt><dd>{s.cycleDaysMedian == null ? '—' : s.cycleDaysMedian < 1 ? '<1d' : `${s.cycleDaysMedian}d`}<span>median, start (or creation) to done</span></dd></div>
                    <div><dt>Finished</dt><dd>{s.storiesDone30 + s.subtasksDone30}<span>{plural(s.storiesDone30, 'story', 'stories')} · {plural(s.subtasksDone30, 'sub-task')}</span></dd></div>
                    <div><dt>Carried over</dt><dd>{s.carryOver}<span>sprint carry-overs on open stories</span></dd></div>
                    <div><dt>Comments</dt><dd>{data.comments30}<span>written on tasks</span></dd></div>
                    {reviewed > 0 && <div><dt>QA reviews given</dt><dd>{reviewed}<span>{data.reviewed30.pass} passed · {data.reviewed30.rework} sent back</span></dd></div>}
                  </dl>
                </Card>
                <Card title="Open work" sub="by status">
                  {s.open === 0 ? <div className="empty-state-sm">Nothing open.</div> : (
                    <>
                      <StackBar parts={parts} total={s.open} label="Open tasks by status" />
                      <div className="team-status-legend">
                        {parts.map(p => (
                          <span key={p.key}><i className="team-status-dot" style={{ '--status-color': p.color }} />{p.label} <strong>{p.count}</strong></span>
                        ))}
                      </div>
                    </>
                  )}
                </Card>
                {data.byProject.length > 0 && (
                  <Card title="By project">
                    <div className="person-table-wrap">
                    <table className="team-table person-projects">
                      <thead><tr><th scope="col">Project</th><th>Open</th><th>Overdue</th><th>Done ({days}d)</th><th>Points ({days}d)</th><th>On time</th><th>QA first pass</th><th>Sent back</th><th>Typical time</th></tr></thead>
                      <tbody>
                        {data.byProject.map(p => (
                          <tr key={p.slug} onClick={() => pickProject(p.slug)} tabIndex={0} title={project === p.slug ? undefined : `Show only ${p.name}`}
                            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickProject(p.slug) } }}>
                            <td><strong>{p.name}</strong></td>
                            <td>{p.open}</td>
                            <td className={p.overdue ? 'team-num--late' : ''}>{p.overdue}</td>
                            <td>{p.done30}</td>
                            <td>{p.points30}</td>
                            <td>{p.dueDone30 ? `${pct(p.onTime30, p.dueDone30)}%` : '—'}</td>
                            <td>{p.passed30 ? `${pct(p.firstPass30, p.passed30)}%` : '—'}</td>
                            <td className={p.sentBack30 ? 'team-num--warn' : ''}>{p.sentBack30}</td>
                            <td>{p.cycleDaysMedian == null ? '—' : p.cycleDaysMedian < 1 ? '<1d' : `${p.cycleDaysMedian}d`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </Card>
                )}
              </div>
            </div>
          </>
        )}
      </main>
      {peek}
    </PeekContext.Provider>
  )
}
