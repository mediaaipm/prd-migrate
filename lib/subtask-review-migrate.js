const { Redis } = require('@upstash/redis')
const { withTaskLock, loadTasks, saveTasks } = require('./task-store')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

// One-off per project: sub-tasks lost In review (lib/subtask-status.js), so every
// sub-task still in In review — or an old QA column — becomes Done (owner's decision,
// 2026-12-08). Stories are untouched. Every list (unversioned + each version),
// archived too, each under its lock. `completedAt` = when it was last updated (the
// hand-over), so throughput charts don't show a spike on migration day.
// Flag `subtask-review-migrated:{slug}`. Runs on the project GET.
const REVIEW_LIKE = new Set(['in-review', 'review', 'qa-ready', 'qa-prod'])

async function migrateSubtaskReview(slug) {
  const kv = getKv()
  if (await kv.get(`subtask-review-migrated:${slug}`)) return null
  const versions = (await kv.smembers(`versions:${slug}`)) || []
  let changed = 0
  for (const v of [null, ...versions]) {
    changed += await withTaskLock(slug, v, async () => {
      const tasks = await loadTasks(slug, v)
      const now = new Date().toISOString()
      let n = 0
      const next = tasks.map(t => {
        if (!t || !t.parentId || !REVIEW_LIKE.has(t.status)) return t
        n++
        return { ...t, status: 'done', completedAt: t.completedAt || t.updatedAt || now, updatedAt: now }
      })
      if (n) await saveTasks(slug, v, next)
      return n
    })
  }
  await kv.set(`subtask-review-migrated:${slug}`, { at: new Date().toISOString(), changed })
  return { changed }
}

module.exports = { migrateSubtaskReview }
