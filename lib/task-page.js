// One page of the Tasks page (list / board / calendar), filtered and sorted on the
// server. The unit is the **story** (root task): a page is N stories, each with its
// whole subtree, as task objects — the plain list GET's shape minus comment bodies
// (`updates` → `commentCount` + `mentioned`, lib/task-comments.js; the task card loads
// the full task), so drag, numbering and the optimistic queue work unchanged on what
// was loaded. A story is on the page when it, or any task under it, matches every
// filter; the browser still dims/narrows inside the loaded stories with its own copy
// of the rule, which can only ever be a subset of what the server matched.
//
// Route: the task-list GETs with ?page=1 (server/api/projects/[slug]/tasks/index.js,
// versions/[version]/tasks/index.js). Calendar mode (?cal=1&dueFrom=&dueTo=) is task
// level: tasks due in the window with their ancestors, plus a capped list of undated
// open tasks.
const { hideOldClosed } = require('./task-closed-filter')
const { slimComments } = require('./task-comments')

const PAGE = 50
const MAX_LIMIT = 500
const CAL_DATED_MAX = 1000
const CAL_UNDATED_MAX = 100
const CLOSED = new Set(['done', 'obsolete'])

const list = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(',')).map(s => String(s).trim()).filter(Boolean)
const ymd = v => String(v || '').slice(0, 10)

// Query → filters. Mirrors the drawers of TaskTree (list) and KanbanBoard (board).
function parseFilters(q = {}) {
  return {
    q: String(q.q || '').toLowerCase().trim(),
    qperson: q.qperson === '1' || q.qperson === true, // the query names a real person
    qdesc: q.qdesc === '1' || q.qdesc === true,       // list view also searches descriptions
    statuses: list(q.status),
    priorities: list(q.priority),
    categories: list(q.category).map(c => (c === '__none' ? '' : c)),
    teams: list(q.team),
    person: String(q.person || '').toLowerCase().trim(),
    startFrom: ymd(q.startFrom), startTo: ymd(q.startTo),
    dueFrom: ymd(q.dueFrom), dueTo: ymd(q.dueTo),
    dueDates: list(q.dueDates).map(ymd),
    dueWindow: String(q.dueWindow || ''), // overdue | this-week | this-month | no-date
  }
}

function isFiltering(f) {
  return !!(f.q || f.statuses.length || f.priorities.length || f.categories.length || f.teams.length || f.person ||
    f.startFrom || f.startTo || f.dueFrom || f.dueTo || f.dueDates.length || f.dueWindow)
}

function effectiveCategory(t, byId) {
  let cur = t
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    if (cur.category) return cur.category
    seen.add(cur.id)
    cur = cur.parentId ? byId[cur.parentId] : null
  }
  return ''
}

const names = t => (Array.isArray(t.assignees) ? t.assignees : t.assignee ? [t.assignee] : [])
  .map(a => String((typeof a === 'object' ? a?.name : a) || '').toLowerCase())

function matchTask(t, f, ctx) {
  const { byId, prefix, now } = ctx
  if (f.q) {
    const q = f.q
    const onPerson = names(t).some(a => a.includes(q)) ||
      (Array.isArray(t.updates) && t.updates.some(u => Array.isArray(u.mentions) && u.mentions.some(m => String(m || '').toLowerCase().includes(q))))
    if (f.qperson) { if (!onPerson) return false }
    else {
      const label = t.seq != null ? `${prefix || ''}${prefix ? '-' : ''}${t.seq}`.toLowerCase() : ''
      const hit = onPerson ||
        String(t.title || '').toLowerCase().includes(q) ||
        (f.qdesc && String(t.description || '').toLowerCase().includes(q)) ||
        String(t.id || '').toLowerCase().includes(q) ||
        (t.seq != null && (String(t.seq) === q || label.includes(q))) ||
        String(t.number || '').includes(q) ||
        String(t.autoNumber || '').includes(q) ||
        String(t.numberOverride || '').includes(q)
      if (!hit) return false
    }
  }
  if (f.statuses.length && !f.statuses.includes(t.status || 'todo')) return false
  if (f.priorities.length && !f.priorities.includes(t.priority || 'medium')) return false
  if (f.categories.length && !f.categories.includes(effectiveCategory(t, byId))) return false
  if (f.teams.length && !(Array.isArray(t.labelIds) && t.labelIds.some(id => f.teams.includes(id)))) return false
  if (f.person && !names(t).some(a => a.includes(f.person))) return false
  const sd = ymd(t.startDate)
  if (f.startFrom && !(sd && sd >= f.startFrom)) return false
  if (f.startTo && !(sd && sd <= f.startTo)) return false
  const dd = ymd(t.dueDate)
  if (f.dueFrom && !(dd && dd >= f.dueFrom)) return false
  if (f.dueTo && !(dd && dd <= f.dueTo)) return false
  if (f.dueDates.length && !f.dueDates.includes(dd)) return false
  if (f.dueWindow) {
    const due = t.dueDate ? new Date(t.dueDate).getTime() : null
    if (f.dueWindow === 'overdue' && (!due || due >= now)) return false
    if (f.dueWindow === 'this-week' && (!due || due < now || due > now + 7 * 86400000)) return false
    if (f.dueWindow === 'this-month' && (!due || due < now || due > now + 30 * 86400000)) return false
    if (f.dueWindow === 'no-date' && due) return false
  }
  return true
}

function stamp(t) {
  const d = t.createdAt ? Date.parse(t.createdAt) : NaN
  if (!Number.isNaN(d)) return d
  return Number.isFinite(Number(t.seq)) ? Number(t.seq) : 0
}
const SORTS = {
  order: (a, b) => (a.order ?? 0) - (b.order ?? 0),
  board: (a, b) => (a.boardOrder ?? a.order ?? 0) - (b.boardOrder ?? b.order ?? 0),
  newest: (a, b) => stamp(b) - stamp(a),
  oldest: (a, b) => stamp(a) - stamp(b),
}

function statusCounts(tasks) {
  const counts = {}
  for (const t of tasks) { const s = t.status || 'todo'; counts[s] = (counts[s] || 0) + 1 }
  return counts
}

// all: the version's full list (numbered, media stripped). opts: { query, prefix, now }.
function taskPage(all, { query = {}, prefix = '', now = Date.now() } = {}) {
  const f = parseFilters(query)
  const archived = all.filter(t => t.archived)
  const liveAll = all.filter(t => !t.archived)
  const days = Number(query.closedDays)
  const { tasks: live, hidden } = days > 0 ? hideOldClosed(liveAll, days, now) : { tasks: liveAll, hidden: 0 }
  const byId = {}
  for (const t of all) byId[t.id] = t
  const ctx = { byId, prefix, now }
  const filtering = isFiltering(f)

  const base = {
    hiddenClosed: hidden,
    counts: statusCounts(live),
    dueDates: [...new Set(live.map(t => ymd(t.dueDate)).filter(Boolean))].sort(),
    archived: archived.map(t => ({ id: t.id, title: t.title, number: t.number ?? null, parentId: t.parentId || null })),
  }

  if (query.cal === '1' || query.cal === true) {
    // Calendar: task level — dated tasks in the window plus undated open tasks
    // (capped). No ancestors: an undated one would land in "Unscheduled".
    const dated = live.filter(t => t.dueDate && matchTask(t, f, ctx)).slice(0, CAL_DATED_MAX)
    const undatedAll = live.filter(t => !t.dueDate && !CLOSED.has(t.status) && matchTask(t, { ...f, dueFrom: '', dueTo: '' }, ctx))
    const undated = undatedAll.slice(0, CAL_UNDATED_MAX)
    const keep = new Set([...dated, ...undated].map(t => t.id))
    return { ...base, tasks: live.filter(t => keep.has(t.id)).map(slimComments), undatedTotal: undatedAll.length, total: dated.length, nextCursor: null }
  }

  // Subtrees by root.
  const kids = new Map()
  for (const t of live) {
    if (t.parentId && byId[t.parentId] && !byId[t.parentId].archived) {
      if (!kids.has(t.parentId)) kids.set(t.parentId, [])
      kids.get(t.parentId).push(t)
    }
  }
  const isRoot = t => !t.parentId || !byId[t.parentId] || byId[t.parentId].archived
  const subtree = root => {
    const out = [root]
    for (let i = 0; i < out.length; i++) for (const c of kids.get(out[i].id) || []) out.push(c)
    return out
  }

  let roots = live.filter(isRoot)
  const trees = new Map(roots.map(r => [r.id, subtree(r)]))
  if (filtering) roots = roots.filter(r => trees.get(r.id).some(t => matchTask(t, f, ctx)))
  roots.sort(SORTS[query.sort] || SORTS.order)

  // Always include the story holding ?include= (a deep link), even off-page / filtered.
  const includeId = query.include ? String(query.include) : ''
  let includeRoot = null
  if (includeId && byId[includeId]) {
    let cur = byId[includeId]
    while (cur && cur.parentId && byId[cur.parentId] && !byId[cur.parentId].archived) cur = byId[cur.parentId]
    if (cur && trees.has(cur.id)) includeRoot = cur
  }

  const limit = Math.min(Math.max(1, Number(query.limit) || PAGE), MAX_LIMIT)
  const offset = Math.max(0, Number(query.cursor) || 0)
  const pageRoots = roots.slice(offset, offset + limit)
  if (includeRoot && !pageRoots.includes(includeRoot)) pageRoots.push(includeRoot)
  const tasks = pageRoots.flatMap(r => trees.get(r.id)).map(slimComments)
  const next = offset + limit
  return {
    ...base,
    tasks,
    total: roots.length,
    storiesAll: trees.size,
    nextCursor: next < roots.length ? String(next) : null,
  }
}

// Client helper: keep only tasks belonging to loaded stories (a PATCH reorder answers
// with the whole list). `rootIds` = the ids of loaded stories.
function keepLoaded(tasks, rootIds) {
  const byId = {}
  for (const t of tasks) byId[t.id] = t
  const rootOf = t => {
    let cur = t
    const seen = new Set()
    while (cur && cur.parentId && byId[cur.parentId] && !seen.has(cur.id)) { seen.add(cur.id); cur = byId[cur.parentId] }
    return cur ? cur.id : null
  }
  return tasks.filter(t => rootIds.has(rootOf(t)))
}

module.exports = { taskPage, parseFilters, matchTask, keepLoaded, PAGE }
