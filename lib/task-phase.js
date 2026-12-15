// The work phase of a status — My tasks tabs, the My tasks board columns, the
// /api/my-tasks `tab` filter and MCP my_tasks `phase`. One definition for all of them.
//   todo     = backlog / todo / up-next (and no status)
//   review   = the QA columns
//   done     = done
//   progress = everything else (in progress, blocked, rework, custom columns)
const TODO_STATUSES = new Set(['backlog', 'todo', 'up-next'])
const REVIEW_STATUSES = new Set(['in-review', 'review', 'qa-ready', 'qa-prod'])

function phaseOf(status) {
  if (status === 'done') return 'done'
  if (TODO_STATUSES.has(status) || !status) return 'todo'
  if (REVIEW_STATUSES.has(status)) return 'review'
  return 'progress'
}

// Does a status belong to a tab? 'open' = every phase but done.
function inPhase(status, tab) {
  if (!tab || tab === 'all') return true
  if (tab === 'open') return phaseOf(status) !== 'done'
  return phaseOf(status) === tab
}

const PHASES = ['progress', 'todo', 'review', 'done', 'open']

module.exports = { phaseOf, inPhase, PHASES, TODO_STATUSES, REVIEW_STATUSES }
