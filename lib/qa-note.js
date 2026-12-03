// The QA "sent back" note a task should show (lib/qa-store.js).
//
// A story QA sent back carries the reason in `task.qa.note` with `qa.state = 'rework'`.
// The note stays while the dev fixes it — in Rework, or moved on to In progress etc. —
// and goes when the story is handed back to QA (state → 'review') or done. Its sub-tasks
// are where devs actually work, so they show their story's note too. Shared by the
// boards, the card modals, My tasks and people pages (server).
//
// lookup(id) → task | undefined, for walking up to the story.
// Returns { note, by, at, rounds, fromStory } or null.
function reworkNote(task, lookup) {
  if (!task) return null
  let story = task
  for (let i = 0; story.parentId && i < 50; i++) {
    const up = lookup(story.parentId)
    if (!up) break
    story = up
  }
  if (story.parentId || !story.qa?.note || story.status === 'done' || story.status === 'obsolete') return null
  // `qa.state` is authoritative; old records without it fall back to the status.
  const sentBack = story.qa.state ? story.qa.state === 'rework' : story.status === 'need-rework'
  if (!sentBack) return null
  return {
    note: story.qa.note,
    by: story.qa.by || null,
    at: story.qa.at || null,
    rounds: Number(story.qa.rounds) || 0,
    fromStory: story !== task,
    storyTitle: story.title,
  }
}

module.exports = { reworkNote }
