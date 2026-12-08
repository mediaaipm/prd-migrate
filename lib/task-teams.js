// Teams — what a task's `labelIds` hold. A fixed set, the same in every project
// (owner's decision, 2026-12-08): no per-project label editor. The field keeps its
// old name (`labelIds`) so stored tasks, the API and the MCP stay compatible; the
// app calls it "Team" everywhere a person reads it. Shared by client and server.
const TEAMS = [
  { id: 'frontend', name: 'Frontend', color: '#2563eb' },
  { id: 'backend', name: 'Backend', color: '#059669' },
  { id: 'mobile', name: 'Mobile', color: '#d97706' },
  { id: 'design', name: 'Design', color: '#db2777' },
  { id: 'qa', name: 'QA', color: '#7c3aed' },
]
const TEAM_IDS = new Set(TEAMS.map(t => t.id))

// Valid team ids only, each once, in TEAMS order.
function teamIdsOf(ids) {
  const set = new Set((Array.isArray(ids) ? ids : []).filter(id => TEAM_IDS.has(id)))
  return TEAMS.map(t => t.id).filter(id => set.has(id))
}

// An old label name (or a team name typed in an import / the MCP) → team id, or null.
// Web → Frontend and UI/UX → Design; anything else that is not a team is dropped.
function teamForName(name) {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!n) return null
  if (['frontend', 'web', 'fe'].includes(n)) return 'frontend'
  if (['backend', 'be', 'api', 'server'].includes(n)) return 'backend'
  if (['mobile', 'app', 'android', 'ios'].includes(n)) return 'mobile'
  if (['design', 'uiux', 'ui', 'ux'].includes(n)) return 'design'
  if (['qa', 'testing', 'test'].includes(n)) return 'qa'
  return null
}

module.exports = { TEAMS, TEAM_IDS, teamIdsOf, teamForName }
