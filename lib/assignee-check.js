// Only people added in the task manager (the `assignees` set — Admin → Users) can be
// assigned to a task. Enforced in the task POST / PUT routes and import; the browser
// picker (components/AssigneeInput.js) only offers those names.
//
// Judged on names being ADDED: a name already on the task (an old free-text name, a
// since-deleted account) is kept when the edit form echoes it back, never refused.
const { Redis } = require('@upstash/redis')
let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

function namesOf(list) {
  return (Array.isArray(list) ? list : [])
    .map(a => (a && typeof a === 'object' ? a.name : a))
    .filter(n => typeof n === 'string' && n.trim())
    .map(n => n.trim())
}

// Names a body asks for: `assignees` (list) and the legacy single `assignee`.
function requestedNames(body) {
  const out = namesOf(body && body.assignees)
  if (body && typeof body.assignee === 'string' && body.assignee.trim()) out.push(body.assignee.trim())
  return out
}

async function knownPeople() {
  return new Set(await getKv().smembers('assignees') || [])
}

// → error message, or null when every newly added name is a person in the tool.
// before: the stored task on an edit (its names are allowed), omitted on create.
async function unknownAssigneeError(body, before) {
  const kept = new Set(before ? requestedNames(before) : [])
  const fresh = [...new Set(requestedNames(body))].filter(n => !kept.has(n))
  if (!fresh.length) return null
  const people = await knownPeople()
  const bad = fresh.filter(n => !people.has(n))
  if (!bad.length) return null
  return `Only people added in the task manager can be assigned — not found: ${bad.join(', ')}.`
}

module.exports = { unknownAssigneeError, knownPeople, namesOf }
