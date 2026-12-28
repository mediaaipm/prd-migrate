// Task search and filtering — on the server, one implementation for every caller
// (GET /api/projects/{slug}/task-search, MCP search_tasks / get_task / list_sprints).
// Callers get only the matching page of lean rows, never the whole list.
//
// The lists come from the task store (lib/task-store.js — cached per server instance,
// per-task storage), so a search costs almost nothing at the database; the filtering,
// sorting and paging happen here instead of in the browser or the tool layer.
//
// Access is the caller's job (the route checks project access + task:view first). The
// *default scope* lives here: with no assignee given, Dev / Designer / QA see their own
// tasks, Team lead / Design lead / Manager themselves and their team (getTeam — a
// Manager's team is every team, as on My tasks → My team), Admin / Super admin everyone.
const { listTasksByVersion } = require('./task-store')
const { getProjectMeta } = require('./prd-store')
const { epicIdsOf } = require('./epic-ids')
const { TEAMS } = require('./task-teams')
const { inPhase } = require('./task-phase')
const { normRole } = require('./roles')
const { getTeam, TEAM_LEAD_ROLES } = require('./team')

const { Redis } = require('@upstash/redis')
let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

const LIMIT_DEFAULT = 50
const LIMIT_MAX = 200
// order = list order; updated / created = newest first; due = soonest; priority =
// highest, then oldest; newest = latest version then highest number (story pickers);
// planning = most carried-over, then priority (sprint planner).
const SORTS = ['order', 'updated', 'created', 'due', 'priority', 'newest', 'planning']
const pointsOf = t => { const n = Number(t && t.points); return Number.isFinite(n) && n > 0 ? n : 1 }
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

class SearchError extends Error { constructor(m) { super(m); this.status = 400 } }

const namesOf = list => (Array.isArray(list) ? list : []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)

function keyOf(meta, t) {
  if (t.seq == null) return t.number ? `#${t.number}` : t.id
  return meta.taskPrefix ? `${meta.taskPrefix}-${t.seq}` : `#${t.seq}`
}

// "ENG-123", "#123", "123" or a task id → the task, or null.
function findRef(all, ref) {
  const s = String(ref ?? '').trim()
  if (!s) return null
  const byId = all.find(t => t.id === s)
  if (byId) return byId
  const m = /^(?:([A-Za-z][A-Za-z0-9]*)-|#)?(\d+)$/.exec(s)
  return m ? all.find(t => t.seq != null && String(t.seq) === m[2]) || null : null
}

async function defaultScope(user) {
  const role = user.isAdmin === true && !user.role ? 'superadmin' : normRole(user.role)
  if (role === 'admin' || role === 'superadmin') return { names: null, label: 'everyone (admin default)' }
  if (TEAM_LEAD_ROLES.includes(role)) {
    const team = await getTeam(user.name, role)
    const names = [user.name, ...team.map(m => m.name)]
    return { names, label: `you and your team (${names.length} people) — default for ${role}` }
  }
  return { names: [user.name], label: `assigned to you (${user.name}) — default` }
}

const csv = v => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(s => String(s).trim()).filter(Boolean)
const encodeCursor = o => Buffer.from(JSON.stringify({ o })).toString('base64url')
function decodeCursor(c) {
  if (!c) return 0
  try { const o = JSON.parse(Buffer.from(String(c), 'base64url').toString('utf8')).o; return Number.isInteger(o) && o >= 0 ? o : 0 } catch { return 0 }
}

// byId / kids are keyed `${version}:${id}` — ids are only unique within one list.
const vk = (v, id) => `${v || ''}:${id}`

function rowOf(meta, t, byId, kids) {
  const parent = t.parentId ? byId.get(vk(t.version, t.parentId)) : null
  // A story's whole subtree: sub-task counts and points (unestimated counts as 1).
  let sub = null
  if (!t.parentId && kids) {
    let total = 0, done = 0, points = pointsOf(t)
    const stack = [...(kids.get(vk(t.version, t.id)) || [])]
    for (let guard = 0; stack.length && guard < 5000; guard++) {
      const c = stack.pop()
      if (c.status !== 'obsolete') { total++; if (c.status === 'done') done++; points += pointsOf(c) }
      stack.push(...(kids.get(vk(c.version, c.id)) || []))
    }
    sub = { subtasks: total, subtasksDone: done, subtreePoints: points }
  }
  return {
    key: keyOf(meta, t),
    id: t.id,
    seq: t.seq ?? null,
    number: t.number || '',
    version: t.version || null,
    title: t.title,
    kind: t.parentId ? 'subtask' : 'story',
    parentId: t.parentId || null,
    parent: parent ? { id: parent.id, key: keyOf(meta, parent), title: parent.title } : null,
    status: t.status,
    priority: t.priority || null,
    points: t.points ?? null,
    ...(t.parentId ? { hours: t.hours ?? null } : {}),
    assignees: namesOf(t.assignees),
    dueDate: t.dueDate || null,
    epicIds: epicIdsOf(t),
    teams: (t.labelIds || []).map(id => TEAMS.find(x => x.id === id)?.name).filter(Boolean),
    labelIds: t.labelIds || [],
    carryOver: Number(t.carryOver) || 0,
    archived: !!t.archived,
    updatedAt: t.updatedAt || t.createdAt || null,
    createdAt: t.createdAt || null,
    ...(sub || {}),
  }
}

// filters (all optional; strings as they arrive in a query):
//   q (+ qmode=phrase), status (csv), open, phase, kind (story|subtask|any), assignee (me|all|name),
//   parent (key/id), epic (id | __none = no existing epic), notEpic (id), notStatus (csv),
//   notInOpenSprint (1 = skip stories already in a planned/active sprint),
//   version (name|latest), ids (csv), ref (key/id — one task), sort (see SORTS), limit, cursor
async function searchTasks(slug, user, f = {}) {
  const [groups, meta] = await Promise.all([listTasksByVersion(slug), getProjectMeta(slug)])
  if (!meta) throw new SearchError('No such project.')
  const all = groups.flatMap(g => g.tasks.map(t => ({ ...t, version: g.version }))).filter(t => !t.archived)
  const byId = new Map(all.map(t => [vk(t.version, t.id), t]))
  const kids = new Map()
  for (const t of all) if (t.parentId) { const k = vk(t.version, t.parentId); if (!kids.has(k)) kids.set(k, []); kids.get(k).push(t) }

  if (f.ref != null && f.ref !== '') {
    const t = findRef(all, f.ref)
    return { scope: 'one task', total: t ? 1 : 0, items: t ? [rowOf(meta, t, byId, kids)] : [], nextCursor: null }
  }

  const statuses = csv(f.status)
  const statusSet = statuses.length ? new Set(statuses) : null
  const ids = csv(f.ids)
  const idSet = ids.length ? new Set(ids) : null
  const words = String(f.q || '').toLowerCase().split(/\s+/).filter(Boolean)
  // qmode=phrase: the typed text as one phrase in the tree number + title (Backlog,
  // Sprint planner, Epics picker). Default: every word anywhere in key / number / title / version.
  const phrase = f.qmode === 'phrase' ? String(f.q || '').trim().toLowerCase() : ''
  const open = f.open === true || f.open === '1' || f.open === 'true'
  const kind = f.kind === 'story' || f.kind === 'subtask' ? f.kind : null
  const version = f.version === 'latest' ? meta.latestVersion || null : f.version || null
  const notStatus = new Set(csv(f.notStatus))
  // Epic filters read the epic index once: "no epic" means no epic that still exists.
  let liveEpics = null
  if (f.epic === '__none') liveEpics = new Set((await getKv().smembers(`epics:${slug}`)) || [])
  let inOpenSprint = null
  if (f.notInOpenSprint === '1' || f.notInOpenSprint === true) {
    const { listSprintsSlim } = require('./sprint-store')
    inOpenSprint = new Set((await listSprintsSlim(slug)).filter(s => s.status !== 'completed').flatMap(s => s.storyIds || []))
  }
  let parentId = null
  if (f.parent) {
    const p = findRef(all, f.parent)
    if (!p) throw new SearchError(`Task "${f.parent}" not found.`)
    parentId = p.id
  }

  // Who: explicit assignee wins; a parent / id list means "the whole set"; else the role default.
  const asked = typeof f.assignee === 'string' && f.assignee.trim() ? f.assignee.trim() : null
  const everyone = asked && /^(all|any|anyone|everyone|\*)$/i.test(asked)
  const scope = !asked && !parentId && !idSet ? await defaultScope(user) : null
  const whoList = everyone ? null : asked ? [asked.toLowerCase() === 'me' ? user.name : asked] : scope ? scope.names : null
  const whoSet = whoList && new Set(whoList.map(n => String(n).toLowerCase()))

  const matches = t =>
    (!idSet || idSet.has(t.id)) &&
    (!statusSet || statusSet.has(t.status)) &&
    (!open || (t.status !== 'done' && t.status !== 'obsolete')) &&
    (!f.phase || inPhase(t.status, f.phase)) &&
    (!kind || (kind === 'story' ? !t.parentId : !!t.parentId)) &&
    (!parentId || t.parentId === parentId) &&
    (!f.epic || (f.epic === '__none' ? !epicIdsOf(t).some(id => liveEpics.has(id)) : epicIdsOf(t).includes(f.epic))) &&
    (!f.notEpic || !epicIdsOf(t).includes(f.notEpic)) &&
    (!notStatus.size || !notStatus.has(t.status)) &&
    (!inOpenSprint || !inOpenSprint.has(t.id)) &&
    (!version || t.version === version) &&
    (phrase ? `${t.number || ''} ${t.title || ''}`.toLowerCase().includes(phrase)
      : !words.length || words.every(w => `${keyOf(meta, t)} ${t.seq ?? ''} ${t.number || ''} ${t.title || ''} v${t.version || ''}`.toLowerCase().includes(w)))
  const assigned = t => !whoSet || namesOf(t.assignees).some(n => whoSet.has(n.toLowerCase()))

  const pool = all.filter(matches)
  const hits = pool.filter(assigned)

  const sort = SORTS.includes(f.sort) ? f.sort : 'order'
  const time = v => Date.parse(v || 0) || 0
  if (sort === 'updated') hits.sort((a, b) => time(b.updatedAt || b.createdAt) - time(a.updatedAt || a.createdAt))
  else if (sort === 'created') hits.sort((a, b) => time(b.createdAt) - time(a.createdAt))
  else if (sort === 'due') hits.sort((a, b) => (a.dueDate ? time(a.dueDate) : Infinity) - (b.dueDate ? time(b.dueDate) : Infinity))
  else if (sort === 'priority') hits.sort((a, b) => (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2) || String(a.createdAt).localeCompare(String(b.createdAt)))
  else if (sort === 'newest') hits.sort((a, b) => String(b.version || '').localeCompare(String(a.version || ''), undefined, { numeric: true }) || (Number(b.seq) || 0) - (Number(a.seq) || 0))
  else if (sort === 'planning') hits.sort((a, b) => (Number(b.carryOver) || 0) - (Number(a.carryOver) || 0) || (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2))

  const limit = Math.min(Math.max(Number(f.limit) || LIMIT_DEFAULT, 1), LIMIT_MAX)
  const offset = decodeCursor(f.cursor)
  const page = hits.slice(offset, offset + limit)
  return {
    scope: scope ? `${scope.label}${scope.names ? '; assignee "all" for everyone' : ''}` : whoList ? `assigned to ${whoList[0]}` : 'everyone',
    total: hits.length,
    ...(scope && scope.names ? { othersMatching: pool.length - hits.length } : {}),
    items: page.map(t => rowOf(meta, t, byId, kids)),
    nextCursor: offset + limit < hits.length ? encodeCursor(offset + limit) : null,
  }
}

module.exports = { searchTasks, SearchError, LIMIT_MAX, LIMIT_DEFAULT, SORTS, keyOf, findRef }
