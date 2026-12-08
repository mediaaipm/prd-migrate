const { Redis } = require('@upstash/redis')
const { withTaskLock, loadTasks, saveTasks } = require('./task-store')
const { FIBONACCI_POINTS } = require('./story-points')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

// One-off per project: the scale tops out at 13 (lib/story-points.js, 21 dropped —
// owner's decision, 2026-12-08), so every estimate above it becomes 13. Every list
// (unversioned + each version), archived too, each under its lock.
// Flag `points-capped:{slug}`. Runs on the project GET.
const MAX = FIBONACCI_POINTS[FIBONACCI_POINTS.length - 1]

async function migratePointsCap(slug) {
  const kv = getKv()
  if (await kv.get(`points-capped:${slug}`)) return null
  const versions = (await kv.smembers(`versions:${slug}`)) || []
  let changed = 0
  for (const v of [null, ...versions]) {
    changed += await withTaskLock(slug, v, async () => {
      const tasks = await loadTasks(slug, v)
      let n = 0
      const next = tasks.map(t => {
        if (!t || !(Number(t.points) > MAX)) return t
        n++
        return { ...t, points: MAX }
      })
      if (n) await saveTasks(slug, v, next)
      return n
    })
  }
  await kv.set(`points-capped:${slug}`, { at: new Date().toISOString(), changed })
  return { changed }
}

module.exports = { migratePointsCap }
