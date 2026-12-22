// Role policy — the superadmin-defined capability ceiling for each role bucket
// (`admin`, `manager`, `teamlead`, `designlead`, `user` = Dev, `designer`, `qa`; see lib/roles.js), plus the
// status blocklist for devs and QA. Policies are PER PROJECT:
//   role-policy          -> global default (fallback for any project without one)
//   role-policy:{slug}   -> that project's override (full policy, not a merge)
//
// A project with no override inherits the global default. Enforcement loads the
// effective policy per request in the project-scoped API routes.
const { Redis } = require('@upstash/redis')
const { ALL_PERMISSIONS, VIEW_PERMISSIONS, DEFAULT_ROLE_POLICY } = require('./permissions')

// Bumped when the permission catalogue grows in a way a stored policy could not
// have opted into. v1 policies predate the `*:view` permissions, so applying one
// verbatim would silently blind every user; v2 policies predate regular users adding
// sub-tasks — see upgrade() below.
const POLICY_VERSION = 7

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

const GLOBAL_KEY = 'role-policy'
const keyFor = slug => `role-policy:${slug}`

// Keep only known permission strings, de-duplicated.
function sanitize(list, fallback) {
  if (!Array.isArray(list)) return [...fallback]
  return [...new Set(list.filter(p => ALL_PERMISSIONS.includes(p)))]
}

// Status keys are free-form (custom columns are per-project). Mirrors slugify()
// in components/KanbanBoard.js so a restricted key matches a column's key.
function normStatus(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

// Statuses that can never be blocklisted: `in-review` is how a dev hands a story to
// QA — the whole QA flow depends on it (lib/qa-store.js). Dropped on read and on save,
// so an older policy that still lists it stops blocking devs straight away.
const NEVER_RESTRICTED = ['in-review']

function sanitizeStatuses(list, fallback) {
  if (!Array.isArray(list)) return [...fallback]
  return [...new Set(list.map(normStatus).filter(s => s && !NEVER_RESTRICTED.includes(s)))]
}

function isStatusRestricted(list, status) {
  if (!Array.isArray(list) || !status) return false
  return list.map(normStatus).includes(normStatus(status))
}

// Brings a stored policy up to the current version, one step at a time:
//   < v2  predates the visibility permissions — grant them (audit stays admin-only)
//         so an upgrade never takes away access someone had
//   < v3  predates "regular users add sub-tasks" — the user ceiling gains task:create
//         (children only, lib/task-nesting.js)
// A policy saved since carries the new version, so a superadmin who then removes
// task:create from users keeps it removed.
function upgrade(shaped, src) {
  if (!src || typeof src !== 'object') return shaped
  const v = Number(src.v) || 0
  let out = shaped
  if (v < 2) {
    const views = VIEW_PERMISSIONS.filter(p => p !== 'audit:view')
    out = {
      ...out,
      user: [...new Set([...out.user, ...views])],
      admin: [...new Set([...out.admin, ...VIEW_PERMISSIONS])],
    }
  }
  if (v < 3) out = { ...out, user: [...new Set([...out.user, 'task:create'])] }
  // < v4  predates the role split. Buckets the stored policy never had are derived
  //       from what it DID say, so a project that trimmed its users keeps those trims
  //       for QA and team leads; admins gain the QA verdict; and devs may hand a
  //       story to QA (`in-review` leaves the blocklist).
  if (v < 4) {
    const has = k => Array.isArray(src[k])
    out = {
      ...out,
      admin: [...new Set([...out.admin, 'qa:review'])],
      qa: has('qa') ? out.qa : [...new Set([...out.user, 'qa:review'])],
      teamlead: has('teamlead') ? out.teamlead : [...new Set([...out.user, 'qa:review', 'project:update'])],
      manager: has('manager') ? out.manager : [...new Set([...out.admin, 'qa:review'])].filter(p => p !== 'snapshot:manage' && p !== 'audit:view'),
      userRestrictedStatuses: out.userRestrictedStatuses.filter(st => st !== 'in-review'),
    }
  }
  // < v5  predates the design roles: Designer starts from what Devs may do here,
  //       Design lead from what Team leads may do, so a project's trims carry over.
  if (v < 5) {
    const has = k => Array.isArray(src[k])
    out = {
      ...out,
      designer: has('designer') ? out.designer : [...out.user],
      designlead: has('designlead') ? out.designlead : [...out.teamlead],
    }
  }
  // < v6  predates story:create — adding a story was fixed to leads + QA. Those
  //       buckets gain it (where they may create tasks at all), so nothing changes
  //       until an admin edits it; devs, designers and design leads stay without.
  if (v < 6) {
    const add = list => (list.includes('task:create') ? [...new Set([...list, 'story:create'])] : list)
    out = { ...out, qa: add(out.qa), teamlead: add(out.teamlead), manager: add(out.manager), admin: add(out.admin) }
  }
  // < v7  predates sprint:plan (adding stories to a sprint was project:update only).
  //       QA gains it where it may edit tasks; buckets that plan sprints already
  //       (project:update) gain it so the catalogue reads true. Devs/designers stay without.
  if (v < 7) {
    const plan = list => [...new Set([...list, 'sprint:plan'])]
    const ifUpdate = list => (list.includes('project:update') ? plan(list) : list)
    out = {
      ...out,
      qa: out.qa.includes('task:update') ? plan(out.qa) : out.qa,
      teamlead: ifUpdate(out.teamlead), designlead: ifUpdate(out.designlead),
      manager: ifUpdate(out.manager), admin: ifUpdate(out.admin),
    }
  }
  return out
}

function shape(src, fallback) {
  const s = src && typeof src === 'object' ? src : {}
  return upgrade({
    v: POLICY_VERSION,
    user: sanitize(s.user, fallback.user),
    qa: sanitize(s.qa, fallback.qa),
    teamlead: sanitize(s.teamlead, fallback.teamlead),
    designer: sanitize(s.designer, fallback.designer),
    designlead: sanitize(s.designlead, fallback.designlead),
    manager: sanitize(s.manager, fallback.manager),
    admin: sanitize(s.admin, fallback.admin),
    userRestrictedStatuses: sanitizeStatuses(s.userRestrictedStatuses, fallback.userRestrictedStatuses),
  }, src)
}

async function readKey(key) {
  let raw
  try { raw = await getKv().get(key) } catch { raw = null }
  if (raw == null) return null
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return null }
  }
  return typeof raw === 'object' ? raw : null
}

// Every permission check resolves a policy, and a single request runs several —
// worse, an image-heavy board fires one media request per attachment, each of which
// read `role-policy` and `role-policy:{slug}` from redis all over again. Memoise the
// in-flight read briefly; writes bust it, so a save in /settings/roles is still
// visible immediately. Mirrors getUserAccess() in lib/user-access.js.
const CACHE_TTL_MS = 2000
const cache = new Map()

function readKeyCached(key) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise
  const promise = readKey(key).catch(err => { cache.delete(key); throw err })
  cache.set(key, { at: Date.now(), promise })
  return promise
}

// The global default (falls back to the built-in DEFAULT_ROLE_POLICY).
async function getGlobalRolePolicy() {
  return shape(await readKeyCached(GLOBAL_KEY), DEFAULT_ROLE_POLICY)
}

// A project's own override, or null if it inherits the global default.
async function getProjectPolicyRaw(slug) {
  if (!slug) return null
  const raw = await readKeyCached(keyFor(slug))
  return raw ? shape(raw, DEFAULT_ROLE_POLICY) : null
}

// What actually applies to a project: its override if set, else the global default.
async function getEffectiveRolePolicy(slug) {
  if (slug) {
    const own = await getProjectPolicyRaw(slug)
    if (own) return own
  }
  return getGlobalRolePolicy()
}

// Writes stamp the current version, so an explicit save may revoke a view
// permission without upgrade() handing it straight back.
async function setGlobalRolePolicy(policy) {
  const clean = shape({ ...policy, v: POLICY_VERSION }, DEFAULT_ROLE_POLICY)
  await getKv().set(GLOBAL_KEY, JSON.stringify(clean))
  cache.delete(GLOBAL_KEY)
  return clean
}

async function setProjectRolePolicy(slug, policy) {
  const clean = shape({ ...policy, v: POLICY_VERSION }, DEFAULT_ROLE_POLICY)
  await getKv().set(keyFor(slug), JSON.stringify(clean))
  cache.delete(keyFor(slug))
  return clean
}

// Drop a project's override so it inherits the global default again.
async function clearProjectRolePolicy(slug) {
  await getKv().del(keyFor(slug))
  cache.delete(keyFor(slug))
}

module.exports = {
  NEVER_RESTRICTED,
  getGlobalRolePolicy,
  getProjectPolicyRaw,
  getEffectiveRolePolicy,
  setGlobalRolePolicy,
  setProjectRolePolicy,
  clearProjectRolePolicy,
  isStatusRestricted,
  normStatus,
}
