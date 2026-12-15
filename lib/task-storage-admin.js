const { storage, withTaskLock, taskListKeys } = require('./task-store')

// Moves task lists from the old one-string format to the per-task hash format
// (lib/task-store.js, "Hash storage") and back. Run from Admin → Task storage
// (server/api/admin/task-storage.js, superadmin). Every step is per list, under that
// list's task lock, and verified: a converted list must read back identical to the old
// string, or the new keys are removed again and the old string stays in use. The old
// string key is never modified by convert, so it stays as the backup until cleanup.
const {
  rawKv, hKey, idsKey, seqKey, chgKey, fromKey, revKey, IDS_MARK, hashFull, materialize, cacheDrop, newRev, currentLock,
} = storage

// Upstash rejects requests over 10 MB; leave room for JSON escaping.
const MAX_CONVERT_BYTES = 8 * 1024 * 1024

const H_CONVERT = `
if redis.call("get", KEYS[1]) ~= ARGV[1] then return -1 end
if redis.call("exists", KEYS[2]) == 1 then return -2 end
redis.call("del", KEYS[3], KEYS[4])
local seq = tonumber(ARGV[2])
local i = 4
while i < #ARGV do redis.call("hset", KEYS[4], ARGV[i], ARGV[i + 1]); redis.call("zadd", KEYS[3], seq, ARGV[i]); i = i + 2 end
redis.call("set", KEYS[5], ARGV[3])
redis.call("zadd", KEYS[3], seq, "${IDS_MARK}")
redis.call("set", KEYS[6], redis.call("get", KEYS[7]) or "")
redis.call("set", KEYS[2], ARGV[2])
return 1`

const H_REVERT = `
if redis.call("get", KEYS[1]) ~= ARGV[1] then return -1 end
redis.call("set", KEYS[2], ARGV[2])
redis.call("set", KEYS[3], ARGV[3])
redis.call("del", KEYS[4], KEYS[5], KEYS[6], KEYS[7], KEYS[8])
return 1`

const H_UNDO = 'redis.call("del", KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]) return 1'

function parseKey(key) {
  const m = /^tasks:([^:]+):(.+)$/.exec(key)
  if (!m) throw new Error(`Not a task list key: ${key}`)
  return { slug: m[1], version: m[2] === '__root' ? null : m[2] }
}

async function allListKeys(slug) {
  const slugs = slug ? [slug] : ((await rawKv().smembers('projects')) || []).sort()
  const out = []
  for (const s of slugs) out.push(...(await taskListKeys(s)))
  return out
}

// Cheap: sizes and counts only, never the lists themselves.
async function status(slug) {
  const keys = await allListKeys(slug)
  const kv = rawKv()
  const rows = await Promise.all(keys.map(async key => {
    const [seq, oldBytes, hlen] = await Promise.all([kv.get(seqKey(key)), kv.strlen(key), kv.hlen(hKey(key))])
    const { slug: s, version } = parseKey(key)
    return {
      key, slug: s, version: version || '__root',
      format: seq != null ? 'hash' : Number(oldBytes) > 0 ? 'string' : 'empty',
      oldBytes: Number(oldBytes) || 0,
      tasks: seq != null ? Number(hlen) || 0 : null,
    }
  }))
  return rows
}

// What would be stored: the old list, checked. Problems block a conversion.
function check(raw) {
  if (raw == null) return { tasks: [], problems: [] }
  let tasks
  try { tasks = JSON.parse(raw) } catch { return { tasks: null, problems: ['not valid JSON'] } }
  if (!Array.isArray(tasks)) return { tasks: null, problems: ['not a list'] }
  const problems = []
  const seen = new Set()
  tasks.forEach((t, i) => {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !t.id) problems.push(`entry ${i} has no id`)
    else if (seen.has(t.id)) problems.push(`duplicate id ${t.id}`)
    else seen.add(t.id)
  })
  return { tasks, problems: problems.slice(0, 20) }
}

async function dryRun(key) {
  parseKey(key)
  const kv = rawKv()
  const [seq, raw] = await Promise.all([kv.get(seqKey(key)), kv.get(key)])
  if (seq != null) return { key, ok: true, already: true }
  const { tasks, problems } = check(raw)
  const bytes = raw ? Buffer.byteLength(raw) : 0
  if (bytes > MAX_CONVERT_BYTES) problems.push(`too large to convert in one step (${(bytes / 1048576).toFixed(1)} MB)`)
  return { key, ok: !problems.length, tasks: tasks ? tasks.length : 0, bytes, problems }
}

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b)

async function convert(key) {
  const { slug, version } = parseKey(key)
  return withTaskLock(slug, version, async () => {
    const kv = rawKv()
    const lock = currentLock(key)
    const [seq, raw] = await Promise.all([kv.get(seqKey(key)), kv.get(key)])
    if (seq != null) return { key, ok: true, already: true }
    const { tasks, problems } = check(raw)
    const bytes = raw ? Buffer.byteLength(raw) : 0
    if (bytes > MAX_CONVERT_BYTES) problems.push(`too large to convert in one step (${(bytes / 1048576).toFixed(1)} MB)`)
    if (problems.length) return { key, ok: false, problems }

    const pairs = []
    for (const t of tasks) pairs.push(t.id, JSON.stringify(t))
    const r = await kv.eval(
      H_CONVERT,
      [lock.lockKey, seqKey(key), chgKey(key), hKey(key), idsKey(key), fromKey(key), revKey(key)],
      [lock.token, String(Date.now()), JSON.stringify(tasks.map(t => t.id)), ...pairs],
    )
    if (Number(r) === -2) return { key, ok: true, already: true }
    if (Number(r) !== 1) return { key, ok: false, problems: ['the task lock expired — run it again'] }

    // Read it back from redis (not the cache) and compare with the old list.
    cacheDrop(key)
    let back = null
    let why = ''
    try { const e = await hashFull(key); back = e && materialize(e); if (!back) why = 'nothing read back' } catch (err) { why = String(err.message || err) }
    if (back && !sameList(back, tasks)) {
      const i = back.findIndex((t, n) => JSON.stringify(t) !== JSON.stringify(tasks[n]))
      why = back.length !== tasks.length ? `${back.length} tasks read back, expected ${tasks.length}` : `task ${i} (${tasks[i] && tasks[i].id}) differs`
    }
    if (why) {
      await kv.eval(H_UNDO, [seqKey(key), chgKey(key), hKey(key), idsKey(key), fromKey(key)], [])
      cacheDrop(key)
      return { key, ok: false, problems: [`read-back did not match (${why}) — undone, the old list is still in use`] }
    }
    return { key, ok: true, tasks: tasks.length, bytes }
  })
}

// Back to the old string format, with every change made since conversion.
async function revert(key) {
  const { slug, version } = parseKey(key)
  return withTaskLock(slug, version, async () => {
    const kv = rawKv()
    const lock = currentLock(key)
    cacheDrop(key)
    const e = await hashFull(key)
    if (!e) return { key, ok: true, already: true }
    const tasks = materialize(e)
    const r = await kv.eval(
      H_REVERT,
      [lock.lockKey, key, revKey(key), seqKey(key), chgKey(key), hKey(key), idsKey(key), fromKey(key)],
      [lock.token, JSON.stringify(tasks), newRev()],
    )
    cacheDrop(key)
    if (Number(r) !== 1) return { key, ok: false, problems: ['the task lock expired — run it again'] }
    return { key, ok: true, tasks: tasks.length }
  })
}

module.exports = { status, dryRun, convert, revert, allListKeys, parseKey }
