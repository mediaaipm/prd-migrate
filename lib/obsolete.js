// "Obsolete" — a story or sub-task that turned out not to be needed. It is closed
// but NOT done: it leaves every open list, count, progress bar, sprint scope,
// carry-over, reminder and stat (treated like an archived task there), while staying
// visible on the board in its own Obsolete column and in the list view, so it can be
// reopened.
//
//   who      a story: leads only (server: the task PUT routes; client: statusBlockedFor
//            in lib/roles.js). A sub-task: anyone who may move it, as with Done.
//   cascade  a story set Obsolete takes its open sub-tasks with it
//            (lib/task-cascade.js); done sub-tasks stay done.
const OBSOLETE = 'obsolete'
const OBSOLETE_COLUMN = { status: OBSOLETE, label: 'Obsolete', color: '#64748b' }

function isObsolete(t) {
  return !!t && t.status === OBSOLETE
}

// Out of every count and open list: archived, or obsolete.
function isRetired(t) {
  return !!t && (!!t.archived || t.status === OBSOLETE)
}

// Finished one way or the other — nothing left to do.
function isClosedStatus(status) {
  return status === 'done' || status === OBSOLETE
}

// Every project's board gets the Obsolete column, last, without a write to its
// stored layout. A layout that already holds it keeps its own place for it.
function withObsoleteColumn(columns) {
  const list = Array.isArray(columns) ? columns : []
  return list.some(c => c && c.status === OBSOLETE) ? list : [...list, OBSOLETE_COLUMN]
}

module.exports = { OBSOLETE, OBSOLETE_COLUMN, isObsolete, isRetired, isClosedStatus, withObsoleteColumn }
