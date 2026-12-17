// Task comments (`task.updates`) — shared by the server and the browser.
//
// The Tasks page's paged list (lib/task-page.js) does not carry comment bodies: a
// long thread on every task made the page heavy, and the list only ever needed the
// count and who was mentioned (search). Comments are read and posted in the task
// card (TaskPeekModal), which loads the full task.

// Resolve @mentions in comment text against the people list. Matches username, first
// name, or full name with spaces removed (all case-insensitive) — the tokens
// MentionInput inserts.
function parseMentions(text, people) {
  if (!text) return []
  const tokens = (String(text).match(/@[\w.\-]+/g) || []).map(t => t.slice(1).toLowerCase())
  if (!tokens.length) return []
  const hits = new Set()
  for (const p of (people || [])) {
    const uname = (p.username || '').toLowerCase()
    const first = (p.name || '').split(' ')[0].toLowerCase()
    const full = (p.name || '').toLowerCase().replace(/\s+/g, '')
    if (tokens.some(t => t && (t === uname || t === first || t === full))) hits.add(p.name)
  }
  return [...hits]
}

// Count on a full task or a slim list row.
function commentCount(t) {
  if (!t) return 0
  if (Array.isArray(t.updates)) return t.updates.length
  return Number(t.commentCount) || 0
}

// Everyone mentioned in a task's comments (full task or slim row).
function mentionedNames(t) {
  if (!t) return []
  if (Array.isArray(t.updates)) {
    const out = new Set()
    for (const u of t.updates) for (const m of (Array.isArray(u && u.mentions) ? u.mentions : [])) if (m) out.add(String(m))
    return [...out]
  }
  return Array.isArray(t.mentioned) ? t.mentioned : []
}

// A list row without comment bodies: { ...task, commentCount, mentioned }.
function slimComments(t) {
  if (!t || !Array.isArray(t.updates)) return t
  const { updates, ...rest } = t
  return { ...rest, commentCount: updates.length, mentioned: mentionedNames(t) }
}

module.exports = { parseMentions, commentCount, mentionedNames, slimComments }
