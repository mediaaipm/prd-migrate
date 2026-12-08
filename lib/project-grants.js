// Per-person, per-project extra rights — e.g. let one Dev add user stories in one
// project only. Stored as `project-grants:{slug}` = { [personName]: [perm, …] }.
//
// Additive: a grant here gives the person that right in that project on top of their
// role (lib/require-permission.js hasPermission, and the project's /access
// `effective` list the UI reads). It does not override project visibility —
// requireProjectAccess still decides who can open the project. Edited by a super
// admin in Settings → Roles with a project picked (server/api/admin/project-grants.js).
// Renames and deletes follow the person (lib/rename-user.js, assignees DELETE).
const { Redis } = require('@upstash/redis')
const { ALL_PERMISSIONS } = require('./permissions')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

const keyFor = slug => `project-grants:${slug}`

// Same short memo as role policies: one request runs several permission checks.
const CACHE_TTL_MS = 2000
const cache = new Map()

function clean(obj) {
  const out = {}
  for (const [name, perms] of Object.entries(obj && typeof obj === 'object' ? obj : {})) {
    const list = [...new Set((Array.isArray(perms) ? perms : []).filter(p => ALL_PERMISSIONS.includes(p)))]
    if (name && list.length) out[name] = list
  }
  return out
}

async function getProjectGrants(slug) {
  if (!slug) return {}
  const hit = cache.get(slug)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise
  const promise = getKv().get(keyFor(slug)).then(clean).catch(() => ({}))
  cache.set(slug, { at: Date.now(), promise })
  return promise
}

async function projectGrantsFor(slug, name) {
  if (!slug || !name) return []
  return (await getProjectGrants(slug))[name] || []
}

// Replace one person's grant in one project ([] removes them).
async function setProjectGrant(slug, name, perms) {
  const all = clean(await getKv().get(keyFor(slug)))
  const list = clean({ [name]: perms })[name]
  if (list) all[name] = list
  else delete all[name]
  if (Object.keys(all).length) await getKv().set(keyFor(slug), all)
  else await getKv().del(keyFor(slug))
  cache.delete(slug)
  return all
}

// Every project's grants follow a renamed / removed person.
async function forEachGrantList(fn) {
  const slugs = (await getKv().smembers('projects')) || []
  for (const slug of slugs) {
    const all = clean(await getKv().get(keyFor(slug)))
    const next = fn({ ...all })
    if (JSON.stringify(next) === JSON.stringify(all)) continue
    if (Object.keys(next).length) await getKv().set(keyFor(slug), next)
    else await getKv().del(keyFor(slug))
    cache.delete(slug)
  }
}
const renameInProjectGrants = (oldName, newName) => forEachGrantList(all => {
  if (!all[oldName]) return all
  all[newName] = [...new Set([...(all[newName] || []), ...all[oldName]])]
  delete all[oldName]
  return all
})
const removeFromProjectGrants = name => forEachGrantList(all => { delete all[name]; return all })

module.exports = { getProjectGrants, projectGrantsFor, setProjectGrant, renameInProjectGrants, removeFromProjectGrants }
