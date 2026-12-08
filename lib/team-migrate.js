const { Redis } = require('@upstash/redis')
const { withTaskLock, loadTasks, saveTasks } = require('./task-store')
const { TEAM_IDS, teamIdsOf, teamForName } = require('./task-teams')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

// One-off per project: labels → teams (lib/task-teams.js). Each task's `labelIds`
// held ids from the project's own `labels:{slug}` list; they are rewritten to team ids
// by the old label's name (Frontend/Backend/Mobile/Design kept, Web → Frontend,
// UI/UX → Design) and every other label is dropped (owner's decision, 2026-12-08).
// Every list (unversioned + each version), archived tasks too, each under its lock.
// Flag `teams-migrated:{slug}`; the old label list stays in redis, untouched.
// Runs on the project GET.
async function migrateTaskTeams(slug) {
  const kv = getKv()
  if (await kv.get(`teams-migrated:${slug}`)) return null
  const old = (await kv.get(`labels:${slug}`)) || []
  const map = {}
  for (const l of Array.isArray(old) ? old : []) if (l && l.id) map[l.id] = teamForName(l.name)
  const versions = (await kv.smembers(`versions:${slug}`)) || []
  let changed = 0
  for (const v of [null, ...versions]) {
    changed += await withTaskLock(slug, v, async () => {
      const tasks = await loadTasks(slug, v)
      let n = 0
      const next = tasks.map(t => {
        if (!t || !Array.isArray(t.labelIds) || !t.labelIds.length) return t
        const ids = teamIdsOf(t.labelIds.map(id => (TEAM_IDS.has(id) ? id : map[id])))
        if (JSON.stringify(ids) === JSON.stringify(t.labelIds)) return t
        n++
        return { ...t, labelIds: ids }
      })
      if (n) await saveTasks(slug, v, next)
      return n
    })
  }
  await kv.set(`teams-migrated:${slug}`, { at: new Date().toISOString(), changed })
  return { changed }
}

module.exports = { migrateTaskTeams }
