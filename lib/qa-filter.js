// QA board search, person filter, sort and paging — on the server
// (GET /api/projects/{slug}/qa?tab=…, lib/qa-store.js qaQueue builds the lists).
// The page sends its filters and renders the page it gets back.
//
// Tabs: `tasks` = sub-tasks in In review (view only); the others hold stories.
//
// Sorts (`sort`): '' = each tab's own order (Waiting: oldest hand-over first; Dev
// passed: oldest dev pass first; Sent back / Passed: newest verdict first). "When" is
// the moment that tab is about (whenOf).
const QA_TABS = ['review', 'tasks', 'devPassed', 'rework', 'passed']
const QA_SORTS = [
  { key: '', label: 'Default order' },
  { key: 'oldest', label: 'Oldest first' },
  { key: 'newest', label: 'Newest first' },
  { key: 'priority', label: 'Priority (high first)' },
  { key: 'points', label: 'Points (high first)' },
  { key: 'rounds', label: 'Most rounds' },
  { key: 'sprint', label: 'Sprint' },
  { key: 'assignee', label: 'Assignee A–Z' },
  { key: 'title', label: 'Title A–Z' },
]
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const PAGE_DEFAULT = 50
const PAGE_MAX = 200

function whenOf(item, tab) {
  const at = tab === 'review' || tab === 'tasks' ? (item.qa?.submittedAt || item.updatedAt)
    : tab === 'devPassed' ? item.qa?.devPass?.at
      : item.qa?.at
  return Date.parse(at || 0) || 0
}

function sortItems(list, sort, tab) {
  if (!sort) return list
  const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '')
  const cmp = {
    oldest: (a, b) => whenOf(a, tab) - whenOf(b, tab),
    newest: (a, b) => whenOf(b, tab) - whenOf(a, tab),
    priority: (a, b) => (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2) || whenOf(a, tab) - whenOf(b, tab),
    points: (a, b) => (b.points ?? -1) - (a.points ?? -1) || byTitle(a, b),
    rounds: (a, b) => (Number(b.qa?.rounds) || 0) - (Number(a.qa?.rounds) || 0) || whenOf(a, tab) - whenOf(b, tab),
    sprint: (a, b) => (a.sprint ? 0 : 1) - (b.sprint ? 0 : 1) || (a.sprint?.name || '').localeCompare(b.sprint?.name || '', undefined, { numeric: true }) || whenOf(a, tab) - whenOf(b, tab),
    assignee: (a, b) => (a.assignees.length ? 0 : 1) - (b.assignees.length ? 0 : 1) || (a.assignees[0] || '').localeCompare(b.assignees[0] || '') || byTitle(a, b),
    title: byTitle,
  }[sort]
  return cmp ? [...list].sort(cmp) : list
}

const offsetOf = c => { try { const o = JSON.parse(Buffer.from(String(c || ''), 'base64url').toString('utf8')).o; return Number.isInteger(o) && o >= 0 ? o : 0 } catch { return 0 } }
const cursorOf = o => Buffer.from(JSON.stringify({ o })).toString('base64url')

// queue = qaQueue() output. → one page of one tab, plus what the toolbar needs.
function filterQueue(queue, { tab, q, person, sort, limit, cursor } = {}) {
  const t = QA_TABS.includes(tab) ? tab : 'review'
  const s = QA_SORTS.some(x => x.key === sort) ? sort : ''
  const list = queue[t] || []
  const needle = String(q || '').trim().toLowerCase()
  const hits = sortItems(list.filter(i => (!person || i.assignees.includes(person))
    && (!needle || (i.title || '').toLowerCase().includes(needle) || String(i.seq ?? '').includes(needle)
      || (i.description || '').toLowerCase().includes(needle) || (i.story?.title || '').toLowerCase().includes(needle))), s, t)
  const people = new Set()
  for (const k of QA_TABS) for (const i of (queue[k] || [])) (i.assignees || []).forEach(a => people.add(a))
  const n = Math.min(Math.max(Number(limit) || PAGE_DEFAULT, 1), PAGE_MAX)
  const o = offsetOf(cursor)
  return {
    tab: t,
    items: hits.slice(o, o + n),
    total: hits.length,
    nextCursor: o + n < hits.length ? cursorOf(o + n) : null,
    counts: Object.fromEntries(QA_TABS.map(k => [k, (queue[k] || []).length])),
    people: [...people].sort(),
    hasReviewColumn: queue.hasReviewColumn,
  }
}

module.exports = { filterQueue, sortItems, whenOf, QA_TABS, QA_SORTS }
