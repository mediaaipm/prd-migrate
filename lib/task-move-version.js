const { Redis } = require('@upstash/redis')
const { withTaskLock, loadTasks, saveTasks } = require('./task-store')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

// Move a story (root task) and its whole subtree from one version's task list to
// another. `null` = the unversioned list (the "All tasks" tab). Ids and `seq` (the
// ENG-123 key) are project-wide, so sprints, epics, QA and links keep pointing at it.
// Tree numbers are positional per list and simply recompute.
//
// Version-keyed side data moves with it: attachment bytes (`taskatt:`) and the
// activity log (`taskhistory:`). Both are copied before the lists are saved and the
// old keys removed after, so a crash mid-way leaves a spare copy, never a task
// pointing at nothing.

class MoveVersionError extends Error {
  constructor(message, status = 400) { super(message); this.code = 'MOVE_VERSION'; this.status = status }
}

const listKey = v => v || '__root'
const attKey = (slug, v, taskId, attId) => `taskatt:${slug}:${listKey(v)}:${taskId}:${attId}`
const histKey = (slug, v, taskId) => `taskhistory:${slug}:${listKey(v)}:${taskId}`

function mediaIds(t) {
  const ids = []
  for (const a of t.attachments || []) if (a && a.id) ids.push(a.id)
  if (t.cover && !t.cover.attId && t.cover.stored) ids.push('__cover')
  return ids
}

async function copySideData(slug, from, to, tasks) {
  const kv = getKv()
  const oldKeys = []
  for (const t of tasks) {
    for (const attId of mediaIds(t)) {
      const src = attKey(slug, from, t.id, attId)
      const val = await kv.get(src)
      if (val != null) { await kv.set(attKey(slug, to, t.id, attId), val); oldKeys.push(src) }
    }
    const h = histKey(slug, from, t.id)
    const entries = await kv.lrange(h, 0, -1)
    if (entries && entries.length) {
      const dst = histKey(slug, to, t.id)
      await kv.del(dst)
      await kv.rpush(dst, ...entries.map(e => (typeof e === 'string' ? e : JSON.stringify(e))))
      oldKeys.push(h)
    }
  }
  return oldKeys
}

// Move tasks from one list to another, both lists locked (in a fixed key order, so
// two moves in opposite directions queue instead of deadlocking). `pick(src)` returns
// the ids to move; `shape(task, ctx)` may rewrite each moved task. Returns null when
// `pick` chooses nothing.
async function moveBetweenLists(slug, from, to, pick, shape) {
  const [first, second] = [from, to].sort((a, b) => listKey(a).localeCompare(listKey(b)))
  return withTaskLock(slug, first, () => withTaskLock(slug, second, async () => {
    const src = await loadTasks(slug, from)
    const ids = pick(src)
    if (!ids || !ids.size) return null
    const moving = src.filter(t => ids.has(t.id))
    const dst = await loadTasks(slug, to)
    if (dst.some(t => ids.has(t.id))) throw new MoveVersionError('That version already holds this story.', 409)
    const lastOrder = dst.filter(t => !t.parentId).reduce((m, t) => Math.max(m, Number(t.order) || 0), -1)
    const moved = moving.map(t => shape(t, { lastOrder }))
    const oldKeys = await copySideData(slug, from, to, moving)
    // Destination first: a failure between the two saves leaves the tasks in both
    // lists rather than in neither.
    await saveTasks(slug, to, [...dst, ...moved])
    await saveTasks(slug, from, src.filter(t => !ids.has(t.id)))
    if (oldKeys.length) { try { await getKv().del(...oldKeys) } catch {} }
    return moved
  }))
}

function subtreeIds(tasks, rootId) {
  const ids = new Set([rootId])
  for (let grew = true; grew;) {
    grew = false
    for (const t of tasks) if (t.parentId && ids.has(t.parentId) && !ids.has(t.id)) { ids.add(t.id); grew = true }
  }
  return ids
}

async function moveStoryToVersion(slug, from, to, storyId) {
  from = from || null
  to = to || null
  if (from === to) throw new MoveVersionError('The story is already in that version.')
  const versions = (await getKv().smembers(`versions:${slug}`)) || []
  for (const v of [from, to]) if (v && !versions.includes(v)) throw new MoveVersionError(`Version ${v} does not exist.`, 404)
  const now = new Date().toISOString()
  const moved = await moveBetweenLists(slug, from, to, src => {
    const story = src.find(t => t.id === storyId)
    if (!story) throw new MoveVersionError('Story not found in that version.', 404)
    if (story.parentId) throw new MoveVersionError('Only a story can move to another version — sub-tasks go with their story.')
    return subtreeIds(src, storyId)
  }, (t, { lastOrder }) => (t.id === storyId
    ? { ...t, order: lastOrder + 1, numberOverride: undefined, updatedAt: now }
    : { ...t, numberOverride: undefined }))
  return { story: moved.find(t => t.id === storyId), count: moved.length }
}

// One-off retirement of the unversioned list (`__root`, the old "All tasks" tab): the
// Tasks page now opens on the latest version, and new stories land there. Everything
// still in __root moves into the latest version and is ARCHIVED (owner's decision,
// 2026-12-07): it stays readable under "Show archived" but leaves boards, sprints,
// counts and My tasks. Runs once per project (`root-retired:{slug}`), lazily on the
// first project read / root task write after deploy. The raw list is kept first in
// `tasks-root-backup:{slug}`. A project with no version yet keeps using __root.
async function retireRootList(slug) {
  const kv = getKv()
  if (await kv.get(`root-retired:${slug}`)) return null
  const meta = await kv.get(`project:${slug}`)
  const latest = meta && meta.latestVersion
  if (!latest) return null
  const raw = await loadTasks(slug, null)
  if (raw.length) await kv.set(`tasks-root-backup:${slug}`, raw)
  const now = new Date().toISOString()
  const moved = raw.length ? await moveBetweenLists(slug, null, latest, src => new Set(src.map(t => t.id)), (t, { lastOrder }) => {
    const out = { ...t, numberOverride: undefined, archived: true, archivedAt: t.archivedAt || now, retiredFromRoot: true }
    // Stories keep their relative order, placed after the version's own stories.
    if (!t.parentId) out.order = lastOrder + 1 + (Number(t.order) || 0)
    return out
  }) : null
  await kv.set(`root-retired:${slug}`, { at: now, version: latest, count: moved ? moved.length : 0 })
  return { version: latest, count: moved ? moved.length : 0 }
}

// Where a write with no version goes: the latest version once the project has one.
async function defaultVersion(slug) {
  const meta = await getKv().get(`project:${slug}`)
  return (meta && meta.latestVersion) || null
}

// A task addressed with no version (an old link, a card opened before the root list
// was retired): whichever list now holds it — __root first, then each version.
async function resolveTaskVersion(slug, version, taskId) {
  if (version) return version
  const versions = (await getKv().smembers(`versions:${slug}`)) || []
  const entries = [null, ...versions]
  const lists = await getKv().mget(...entries.map(v => `tasks:${slug}:${listKey(v)}`))
  const i = lists.findIndex(l => Array.isArray(l) && l.some(t => t && t.id === taskId))
  return i > 0 ? entries[i] : null
}

module.exports = { moveStoryToVersion, retireRootList, defaultVersion, resolveTaskVersion, MoveVersionError }
