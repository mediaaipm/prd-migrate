// A story's epics. A story (root task) may sit in several epics: `task.epicIds` is the
// list. Stories saved before that carry a single `epicId`; read either through
// epicIdsOf() — never `t.epicId` / `t.epicIds` directly. saveTasks() (lib/task-store.js)
// rewrites the old field into the list on the next save of that task list, and strips
// both from sub-tasks (a sub-task follows its story's epics).
// Shared by the server and the client (plain CommonJS, no imports).
const MAX_EPICS = 20

function epicIdsOf(t) {
  if (!t) return []
  if (Array.isArray(t.epicIds)) return t.epicIds.filter(x => typeof x === 'string' && x)
  return typeof t.epicId === 'string' && t.epicId ? [t.epicId] : []
}

const hasEpic = (t, id) => epicIdsOf(t).includes(id)

// A request value → a clean, de-duplicated list (null/'' → []; a lone string → [it]).
function normalizeEpicIds(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' && v ? [v] : [])
  return [...new Set(list.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))].slice(0, MAX_EPICS)
}

// The epic list a task write asks for, from either the new `epicIds` or the legacy
// single `epicId`; undefined when the body touches neither.
function requestedEpicIds(body) {
  if (!body || typeof body !== 'object') return undefined
  if ('epicIds' in body) return normalizeEpicIds(body.epicIds)
  if ('epicId' in body) return normalizeEpicIds(body.epicId)
  return undefined
}

module.exports = { MAX_EPICS, epicIdsOf, hasEpic, normalizeEpicIds, requestedEpicIds }
