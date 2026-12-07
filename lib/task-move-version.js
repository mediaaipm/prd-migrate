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

async function moveStoryToVersion(slug, from, to, storyId) {
  from = from || null
  to = to || null
  if (from === to) throw new MoveVersionError('The story is already in that version.')
  const versions = (await getKv().smembers(`versions:${slug}`)) || []
  for (const v of [from, to]) if (v && !versions.includes(v)) throw new MoveVersionError(`Version ${v} does not exist.`, 404)

  // Both lists are rewritten, so both are locked — in a fixed order, so two moves in
  // opposite directions queue instead of each holding the lock the other wants.
  const [first, second] = [from, to].sort((a, b) => listKey(a).localeCompare(listKey(b)))
  return withTaskLock(slug, first, () => withTaskLock(slug, second, async () => {
    const src = await loadTasks(slug, from)
    const story = src.find(t => t.id === storyId)
    if (!story) throw new MoveVersionError('Story not found in that version.', 404)
    if (story.parentId) throw new MoveVersionError('Only a story can move to another version — sub-tasks go with their story.')

    const ids = new Set([storyId])
    for (let grew = true; grew;) {
      grew = false
      for (const t of src) if (t.parentId && ids.has(t.parentId) && !ids.has(t.id)) { ids.add(t.id); grew = true }
    }
    const moving = src.filter(t => ids.has(t.id))

    const dst = await loadTasks(slug, to)
    if (dst.some(t => ids.has(t.id))) throw new MoveVersionError('That version already holds this story.', 409)
    const lastOrder = dst.filter(t => !t.parentId).reduce((m, t) => Math.max(m, Number(t.order) || 0), -1)
    const now = new Date().toISOString()
    const moved = moving.map(t => (t.id === storyId
      ? { ...t, order: lastOrder + 1, numberOverride: undefined, updatedAt: now }
      : { ...t, numberOverride: undefined }))

    const oldKeys = await copySideData(slug, from, to, moving)
    // Destination first: a failure between the two saves leaves the story in both
    // lists rather than in neither.
    await saveTasks(slug, to, [...dst, ...moved])
    await saveTasks(slug, from, src.filter(t => !ids.has(t.id)))
    if (oldKeys.length) { try { await getKv().del(...oldKeys) } catch {} }
    return { story: moved.find(t => t.id === storyId), count: moved.length }
  }))
}

module.exports = { moveStoryToVersion, MoveVersionError }
