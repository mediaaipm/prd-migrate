// Account roles. One list, shared by the server gates and the UI.
//
//   superadmin  everything (built-in account + any account given the role)
//   admin       admin pages + whatever the admin ceiling allows
//   manager     leads a team: full task/sprint work, QA verdicts — no admin pages
//   teamlead    adds stories, plans sprints, QA verdicts
//   dev         the regular member (was the unnamed "user" role). Adds sub-tasks only
//   qa          a dev's rights plus the QA verdict (pass / send back for rework)
//   designlead  a team lead for design: adds stories, plans sprints, leads designers
//   designer    a dev's rights, for design work. Adds sub-tasks only; no QA step — may set Done, never QA Review / Rework
//
// Stored as `user:{name}.role`. A regular account written before roles existed has
// no role at all — it reads as `dev`, so nobody's access changed when roles arrived.
//
// Each role is capped by its own bucket in the role policy (lib/role-policy.js). The
// dev bucket keeps its historic key `user` so stored policies stay valid.

const ROLES = [
  { key: 'superadmin', label: 'Super admin' },
  { key: 'admin', label: 'Admin' },
  { key: 'manager', label: 'Manager' },
  { key: 'teamlead', label: 'Team lead' },
  { key: 'designlead', label: 'Design lead' },
  { key: 'dev', label: 'Dev' },
  { key: 'designer', label: 'Designer' },
  { key: 'qa', label: 'QA' },
]

// Roles an admin assigns to a team member. Admin and superadmin are made elsewhere
// (Admin → Admins, superadmin only).
const MEMBER_ROLES = ['manager', 'teamlead', 'designlead', 'dev', 'designer', 'qa']

// Policy buckets, in the order the role-policy page shows them.
const POLICY_BUCKETS = [
  { key: 'admin', role: 'admin', label: 'Admin' },
  { key: 'manager', role: 'manager', label: 'Manager' },
  { key: 'teamlead', role: 'teamlead', label: 'Team lead' },
  { key: 'user', role: 'dev', label: 'Dev' },
  { key: 'qa', role: 'qa', label: 'QA' },
  { key: 'designlead', role: 'designlead', label: 'Design lead' },
  { key: 'designer', role: 'designer', label: 'Designer' },
]

// '' / 'user' / anything unknown → dev. Never widens access: an unknown string lands
// on the most limited member role.
function normRole(role) {
  const r = typeof role === 'string' ? role.trim().toLowerCase() : ''
  if (r === 'user' || r === 'viewer' || r === '') return 'dev'
  return ROLES.some(x => x.key === r) ? r : 'dev'
}

function roleLabel(role) {
  const r = normRole(role)
  return ROLES.find(x => x.key === r).label
}

// The policy bucket that caps this role.
function ceilingKey(role) {
  const r = normRole(role)
  if (r === 'dev') return 'user'
  if (r === 'superadmin') return 'admin'
  return r
}

function ceilingFor(policy, role) {
  if (!policy) return []
  return policy[ceilingKey(role)] || policy.user || []
}

// Leads shape the work: they add stories (no nesting floor) and are exempt from the
// status blocklist that holds back devs and QA. Admin and superadmin included.
function isLeadRole(role) {
  const r = normRole(role)
  return r === 'superadmin' || r === 'admin' || r === 'manager' || r === 'teamlead' || r === 'designlead'
}

// Same, for a session user. A legacy superadmin session carries isAdmin with no role.
function isLeadUser(user) {
  if (!user) return false
  if (user.isAdmin === true && !user.role) return true
  return isLeadRole(user.role)
}

// MCP (/api/mcp, API tokens, connector sign-in): open to every signed-in account
// (2026-12-15; was superadmin-only 2026-12-14 for Upstash bandwidth). Kept as the one
// gate, checked on every MCP request, so it can be narrowed again in one place. What a
// person may do through MCP is still their own permissions — tools run the app handlers.
function mcpAllowed(user) {
  return !!user
}

// Designers have no QA step: their work goes straight to Done. So a designer may move
// a task to Done even when the dev blocklist holds it back, and never into the QA
// statuses (QA Review / Rework) — those stay for dev work.
const DESIGNER_SKIP_STATUSES = ['in-review', 'need-rework']

// The statuses this role may not move a task into, given the project's blocklist.
// Leads: none. QA: the blocklist minus Done (closing a story is QA's sign-off —
// qaSelfDoneBarred keeps their own stories out). Designer: the blocklist minus Done,
// plus the QA statuses. Others: the blocklist.
function restrictedStatusesFor(role, list) {
  if (isLeadRole(role)) return []
  const base = Array.isArray(list) ? list : []
  if (normRole(role) === 'qa') return base.filter(s => s !== 'done')
  if (normRole(role) !== 'designer') return base
  return [...new Set([...base.filter(s => s !== 'done'), ...DESIGNER_SKIP_STATUSES])]
}

// A QA column: QA Review, Rework, or any custom column keyed `review` / `qa-…`
// (QA Ready Dev, QA Prod). Column keys are slugs of their label, so a column a
// superadmin names "QA something" lands here. None of them apply to a designer.
function isQaStatus(status) {
  const s = String(status || '')
  return DESIGNER_SKIP_STATUSES.includes(s) || s === 'review' || /^qa(-|$)/.test(s)
}

// Whether a status is closed to this user — shared by the pickers (which hide it)
// and the boards' move checks. Leads: never. Others: the role-aware blocklist the
// user carries (login / scopeUserToProject); designers also every QA column.
// `task` (optional): a sub-task may always be set Done — finishing the pieces of a
// story is the dev's own job; the blocklist guards the story (subtaskDoneOpen).
function statusBlockedFor(user) {
  if (!user || isLeadUser(user)) return () => false
  // Re-applied through restrictedStatusesFor: the list rides in the session cookie
  // from sign-in, so a role rule changed since (QA may set Done) still holds for a
  // session that predates it. Idempotent for a list already shaped by it.
  const restricted = new Set(restrictedStatusesFor(user.role, user.restrictedStatuses || []))
  const designer = normRole(user.role) === 'designer'
  return (status, task) => storyObsoleteBarred(user, status, task)
    || qaSelfDoneBarred(user, status, task)
    || (!subtaskDoneOpen(status, task) && (restricted.has(status) || (designer && isQaStatus(status))))
}

// In review / Done / Obsolete on a sub-task are never blocklisted (server: the task PUT routes;
// client: the pickers) — having it checked, finishing
// or dropping a piece of a story is the dev's call. In review there is a teammate's check,
// not the QA step, so designers have it too (lib/subtask-status.js).
function subtaskDoneOpen(status, task) {
  return (status === 'in-review' || status === 'done' || status === 'obsolete') && !!task?.parentId
}

// QA may move a story to Done by hand, but not one they are assigned to — someone
// else signs off their own work (same rule as the Pass verdict, lib/qa-store.js).
// Sub-tasks are unaffected (subtaskDoneOpen). Server: the task PUT routes.
function qaSelfDoneBarred(user, status, task) {
  if (status !== 'done' || task?.parentId || normRole(user?.role) !== 'qa' || !user?.name) return false
  const list = Array.isArray(task?.assignees) ? task.assignees : []
  return list.some(a => (typeof a === 'object' ? a?.name : a) === user.name)
}

// Calling a whole story not needed is a lead's call (lib/obsolete.js).
function storyObsoleteBarred(user, status, task) {
  return status === 'obsolete' && !task?.parentId && !isLeadUser(user)
}

// Reports-to ladder (lib/team.js): Dev/QA/Designer → Team lead or Design lead → Manager. A lead must sit
// above the person (a Manager may also report to another Manager, the top rung);
// admins sit outside teams. Shared by the server check and the Admin picker.
const TEAM_RANK = { dev: 0, qa: 0, designer: 0, teamlead: 1, designlead: 1, manager: 2 }
function canLead(leadRole, role) {
  const l = TEAM_RANK[normRole(leadRole)]
  const r = TEAM_RANK[normRole(role)]
  if (l == null || r == null || l === 0) return false
  return l > r || (l === 2 && r === 2)
}

// Whether to show a name as a link to /people/{name} (components/PersonLink.js). A
// hint only — the server (canViewPerson in lib/team.js) decides; a team lead clicking
// someone outside their team gets the page's "no access" message.
function canOpenProfile(user, name) {
  if (!user?.name || !name) return false
  if (user.name === name) return true
  const role = user.role || (user.isAdmin ? 'admin' : '')
  return ['superadmin', 'admin', 'manager', 'teamlead', 'designlead'].includes(role)
}

module.exports = { mcpAllowed, ROLES, MEMBER_ROLES, POLICY_BUCKETS, normRole, roleLabel, ceilingKey, ceilingFor, isLeadRole, isLeadUser, canLead, canOpenProfile, DESIGNER_SKIP_STATUSES, isQaStatus, restrictedStatusesFor, statusBlockedFor, subtaskDoneOpen, storyObsoleteBarred, qaSelfDoneBarred }
