const { listProjects, getBoardColumns } = require('../../lib/prd-store')
const { isRetired } = require('../../lib/obsolete')
const { listTasksByVersion } = require('../../lib/task-store')
const { hasPermission, visibleProjects } = require('../../lib/require-permission')
const { getSessionUser } = require('../../lib/session')
const { getTeam } = require('../../lib/team')
const { doneAt } = require('../../lib/person-stats')
const { reworkNote } = require('../../lib/qa-note')
const { sendJsonCached } = require('../../lib/etag')
const { inPhase, phaseOf, PHASES } = require('../../lib/task-phase')

// GET /api/my-tasks — every task assigned to the signed-in account, across the
// projects it can see (assignedProjects + project:view + task:view, per project).
// Open tasks are all returned; done ones only from the last DONE_DAYS. Archived never.
//
// ?view=team — the same, for everyone who reports to the caller (lib/team.js), still
// limited to the projects the *caller* can see: a lead never sees a project through
// their team. `team` lists the members; it is empty for someone nobody reports to.
// A Manager's team is every team (lib/team.js allTeams).
//
// Server-side filtering (MCP my_tasks; the page moves to it next): any of
//   ?tab=progress|todo|review|done|open  ?q=words (key or title)  ?project=slug
//   ?person=name  ?limit=(≤200, default 50)  ?cursor=
// returns one page instead: { view, tab, total, items, nextCursor, projects, team, doneDays }.
//
// ?mode=page — the My tasks page: everything it shows, filtered here, not in the browser.
//   tab (progress|todo|review|done|open|board), q (phrase in title / story title),
//   project, person, lead (a manager's "one team"), today=YYYY-MM-DD (the viewer's date,
//   for overdue). → { view, tab, items | open+done (board), counts, alerts, summary
//   (team progress, My team only), projects, team, doneDays }
const DONE_DAYS = 30
const PAGE_DEFAULT = 50
const PAGE_MAX = 200
const MAX_DONE = 100
const MAX_DONE_TEAM = 400 // the team progress summary counts done work per person

function names(list) {
  return (Array.isArray(list) ? list : []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })
  const me = getSessionUser(req)
  if (!me?.name) return res.status(401).json({ error: 'Not signed in.' })
  const team = await getTeam(me.name, me.role)
  const view = req.query.view === 'team' ? 'team' : 'mine'
  const who = new Set(view === 'team' ? team.map(m => m.name) : [me.name])

  const projects = await visibleProjects(req, await listProjects())
  const allowed = await Promise.all(projects.map(async p =>
    (await hasPermission(req, 'project:view', p.slug)) && (await hasPermission(req, 'task:view', p.slug))))
  const mine = projects.filter((_, i) => allowed[i])

  const cutoff = Date.now() - DONE_DAYS * 86400000
  const open = []; const done = []
  const out = await Promise.all(mine.map(async p => {
    const [groups, columns] = await Promise.all([listTasksByVersion(p.slug), getBoardColumns(p.slug)])
    return { p, groups, columns }
  }))

  const projectsOut = []
  for (const { p, groups, columns } of out) {
    let count = 0
    for (const { version, tasks } of groups) {
      const byId = new Map(tasks.map(t => [t.id, t]))
      for (const t of tasks) {
        if (isRetired(t)) continue
        const list = names(t.assignees).concat(t.assignee && typeof t.assignee === 'string' ? [t.assignee] : [])
        if (!list.some(n => who.has(n))) continue
        // Walk up to the story (root task) for context and its epic.
        let story = t
        for (let i = 0; story.parentId && byId.has(story.parentId) && i < 50; i++) story = byId.get(story.parentId)
        const item = {
          id: t.id,
          project: p.slug,
          version,
          seq: t.parentId ? null : (t.seq ?? null),
          number: t.number || '',
          title: t.title,
          status: t.status,
          priority: t.priority || '',
          points: t.points ?? null,
          hours: t.parentId ? (t.hours ?? null) : null,
          dueDate: t.dueDate || null,
          isStory: !t.parentId,
          story: t.parentId && story !== t ? { id: story.id, title: story.title, seq: story.seq ?? null } : null,
          assignees: list,
          // the story's note for its sub-tasks too (lib/qa-note.js); not on done work
          qaNote: t.status === 'done' ? null : (reworkNote(t, id => byId.get(id))?.note || null),
          updatedAt: t.updatedAt || t.createdAt || null,
          // completion stamp, else QA pass time, else last edit (lib/person-stats.js)
          doneAt: t.status === 'done' ? new Date(doneAt(t)).toISOString() : null,
        }
        if (t.status === 'done') {
          if (Date.parse(item.doneAt || 0) >= cutoff) done.push(item)
        } else {
          open.push(item)
        }
        count++
      }
    }
    if (count) projectsOut.push({ slug: p.slug, name: p.name || p.slug, prefix: p.taskPrefix || '', columns: columns || null })
  }

  done.sort((a, b) => (Date.parse(b.doneAt || 0) || 0) - (Date.parse(a.doneAt || 0) || 0))
  const prefixOf = new Map(projectsOut.map(p => [p.slug, p.prefix]))
  for (const i of [...open, ...done]) i.key = i.seq != null && prefixOf.get(i.project) ? `${prefixOf.get(i.project)}-${i.seq}` : i.id

  const q = req.query
  if (q.mode === 'page') return sendJsonCached(req, res, pageView({ q, view, open, done, team, projectsOut }))
  if (q.tab || q.q || q.project || q.person || q.limit || q.cursor) {
    const tab = PHASES.includes(q.tab) ? q.tab : 'open'
    const words = String(q.q || '').toLowerCase().split(/\s+/).filter(Boolean)
    const hits = (tab === 'done' ? done : open.filter(i => inPhase(i.status, tab))).filter(i =>
      (!q.project || i.project === q.project) &&
      (!q.person || i.assignees.includes(q.person)) &&
      (!words.length || words.every(w => `${i.key} ${i.title || ''}`.toLowerCase().includes(w))))
    const limit = Math.min(Math.max(Number(q.limit) || PAGE_DEFAULT, 1), PAGE_MAX)
    let offset = 0
    try { offset = Math.max(0, Number(JSON.parse(Buffer.from(String(q.cursor || ''), 'base64url').toString('utf8')).o) || 0) } catch {}
    return sendJsonCached(req, res, {
      view, tab, total: hits.length,
      items: hits.slice(offset, offset + limit),
      nextCursor: offset + limit < hits.length ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null,
      projects: projectsOut, doneDays: DONE_DAYS,
      team: team.map(m => ({ name: m.name, role: m.role || 'dev', lead: m.lead, direct: m.direct })),
    })
  }
  // ETag'd (lib/etag.js): the page reloads this after every sync, and most reloads
  // find nothing changed — a 304 instead of the whole list again.
  return sendJsonCached(req, res, {
    view,
    open, done: done.slice(0, view === 'team' ? MAX_DONE_TEAM : MAX_DONE), projects: projectsOut, doneDays: DONE_DAYS,
    team: team.map(m => ({ name: m.name, role: m.role || 'dev', lead: m.lead, direct: m.direct })),
  })
}

// --- ?mode=page ------------------------------------------------------------------------
const WEEK = 7 * 86400000
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const byDue = (a, b) =>
  (a.dueDate ? Date.parse(String(a.dueDate).slice(0, 10)) : Infinity) - (b.dueDate ? Date.parse(String(b.dueDate).slice(0, 10)) : Infinity) ||
  (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
  String(a.title || '').localeCompare(String(b.title || ''))
const TITLES = 5 // titles per person in the copyable team update

function pageView({ q, view, open, done, team, projectsOut }) {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(q.today || '') ? q.today : new Date().toISOString().slice(0, 10)
  const overdue = i => !!i.dueDate && String(i.dueDate).slice(0, 10) < today
  const isTeam = view === 'team'
  const members = isTeam ? team.filter(m => !q.lead || m.lead === q.lead || m.name === q.lead) : []
  const inLead = isTeam && q.lead ? new Set(members.map(m => m.name)) : null
  const term = String(q.q || '').trim().toLowerCase()
  // Project + team narrow everything (the summary too); person and search only the list.
  const base = i => (!q.project || i.project === q.project) && (!inLead || i.assignees.some(a => inLead.has(a)))
  const keep = i => base(i) && (!q.person || i.assignees.includes(q.person)) &&
    (!term || (i.title || '').toLowerCase().includes(term) || (i.story?.title || '').toLowerCase().includes(term))

  const counts = { progress: 0, todo: 0, review: 0, open: open.length, done: done.length }
  for (const i of open) counts[phaseOf(i.status)]++
  const alerts = { overdue: open.filter(overdue).length, rework: open.filter(i => i.status === 'need-rework').length }

  const tab = q.tab === 'board' ? 'board' : (PHASES.includes(q.tab) ? q.tab : 'progress')
  const lists = tab === 'board'
    ? { open: open.filter(keep), done: done.filter(keep) }
    : { items: (tab === 'done' ? done : open.filter(i => inPhase(i.status, tab))).filter(keep) }

  let summary = null
  if (isTeam) {
    const now = Date.now()
    const statsOf = (o, d) => {
      const s = { progress: 0, todo: 0, review: 0, blocked: 0, rework: 0, overdue: 0, done7: 0, done30: d.length }
      for (const i of o) { s[phaseOf(i.status)]++; if (i.status === 'blocked') s.blocked++; if (i.status === 'need-rework') s.rework++; if (overdue(i)) s.overdue++ }
      for (const i of d) if (Date.parse(i.doneAt || i.updatedAt || 0) >= now - WEEK) s.done7++
      return s
    }
    const o = open.filter(base), d = done.filter(base)
    const titles = list => ({ titles: list.slice(0, TITLES).map(i => i.title), count: list.length })
    summary = {
      rows: members.map(m => {
        const mo = o.filter(i => i.assignees.includes(m.name))
        const md = d.filter(i => i.assignees.includes(m.name))
        const nowList = mo.filter(i => phaseOf(i.status) === 'progress').sort(byDue)
        return {
          member: m,
          stats: statsOf(mo, md),
          doneWeek: titles(md.filter(i => Date.parse(i.doneAt || i.updatedAt || 0) >= now - WEEK)),
          active: titles(nowList.filter(i => i.status !== 'blocked')),
          blocked: titles(nowList.filter(i => i.status === 'blocked')),
        }
      }),
      total: statsOf(o, d),
    }
  }
  return {
    view, tab, ...lists, counts, alerts, summary, today,
    projects: projectsOut, doneDays: DONE_DAYS,
    team: team.map(m => ({ name: m.name, role: m.role || 'dev', lead: m.lead, direct: m.direct })),
  }
}
