import { useState } from 'react'
import PersonLink from './PersonLink'
import { roleLabel } from '../lib/roles'
import { Sparkline } from './InsightsCharts'

// Per-person performance table (stats from lib/person-stats.js finish()): Teams →
// Member performance and Insights → People. Rows: { name, role, isLead?, stats }.
// The "…30" stats cover whatever window the API used (30 days unless it says).
export const pct = (a, b) => (b ? Math.round((a / b) * 100) : null)
export const fmtPct = v => (v == null ? '—' : `${v}%`)
export const fmtDays = v => (v == null ? '—' : v < 1 ? '<1d' : `${v}d`)

// Every member side by side, last 30 days unless it says open. Click a header to sort.
const PERF_COLS = [
  { key: 'open', label: 'Open', get: s => s.open },
  { key: 'overdue', label: 'Overdue', get: s => s.overdue, late: true },
  { key: 'done30', label: 'Done', get: s => s.done30 },
  { key: 'points30', label: 'Points', get: s => s.points30 },
  { key: 'onTime', label: 'On time', get: s => pct(s.onTime30, s.dueDone30), fmt: fmtPct },
  { key: 'firstPass', label: 'QA first pass', get: s => pct(s.firstPass30, s.passed30), fmt: fmtPct },
  { key: 'sentBack30', label: 'Sent back', get: s => s.sentBack30, warn: true },
  { key: 'cycle', label: 'Typical time', get: s => s.cycleDaysMedian, fmt: fmtDays, asc: true },
]

// `trend` adds a column with done-per-week (stats.weekly) as a sparkline.
// `linkQuery` is appended to each person's page link (Insights passes project + window).
export default function MemberPerformance({ members, trend = false, linkQuery = '' }) {
  const [sort, setSort] = useState({ key: 'done30', dir: -1 })
  const col = PERF_COLS.find(c => c.key === sort.key) || PERF_COLS[2]
  const rows = [...members].sort((a, b) => {
    const x = col.get(a.stats); const y = col.get(b.stats)
    if (x == null && y == null) return a.name.localeCompare(b.name)
    if (x == null) return 1
    if (y == null) return -1
    return (x - y) * sort.dir || a.name.localeCompare(b.name)
  })
  const pick = c => setSort(prev => (prev.key === c.key ? { key: c.key, dir: -prev.dir } : { key: c.key, dir: c.asc ? 1 : -1 }))
  return (
    <div className="person-table-wrap">
      <table className="team-table team-perf">
        <thead>
          <tr>
            <th scope="col">Person</th>
            {PERF_COLS.map(c => (
              <th key={c.key} scope="col" aria-sort={sort.key === c.key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}>
                <button type="button" className={`team-sort${sort.key === c.key ? ' is-on' : ''}`} onClick={() => pick(c)} title={`Sort by ${c.label.toLowerCase()}`}>
                  {c.label}{sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}
                </button>
              </th>
            ))}
            {trend && <th scope="col">Trend</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map(m => (
            <tr key={m.name}>
              <td>
                <span className="team-cell-name">
                  <PersonLink name={m.name} query={linkQuery} className="my-person-avatar" decorative>{m.name.charAt(0).toUpperCase()}</PersonLink>
                  <span>
                    <PersonLink name={m.name} query={linkQuery} className="team-person-name" />
                    <span className="team-cell-sub">{m.isLead ? 'Lead' : roleLabel(m.role)}</span>
                  </span>
                </span>
              </td>
              {PERF_COLS.map(c => {
                const v = c.get(m.stats)
                // Plain counts at 0 fade back; a 0% rate is a signal, so it keeps its ink.
                const tone = v === 0 && !c.fmt ? 'team-num--zero' : c.late && v ? 'team-num--late' : c.warn && v ? 'team-num--warn' : ''
                return <td key={c.key} className={tone}>{c.fmt ? c.fmt(v) : v}</td>
              })}
              {trend && <td><Sparkline values={m.stats.weekly} label={`Done per week, ${m.name}`} /></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
