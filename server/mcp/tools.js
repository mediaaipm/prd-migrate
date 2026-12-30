// The MCP tools (server/api/mcp.js). Every tool runs the app's own API handlers
// in-process as the token's account (runHandler in lib/route-adapter.js), so the
// permission checks, the status blocklist, QA rules, cascades, locks, history and
// audit entries are exactly those of the web app — nothing here decides access.
//
// Scope is day-to-day work: read everything the account can see; create and edit
// tasks, statuses, comments, acceptance ticks, QA verdicts, epic links, sprint
// planning; mark notifications read. No deletes, no admin (users, roles, groups,
// columns, policies, snapshots), no sprint start/complete.
//
// Tasks are named by their key (ENG-123 — project prefix + seq) or their id; the
// version a task lives in is found for the caller.
import { runHandler } from '../../lib/route-adapter'
import projectsIndex from '../api/projects/index.js'
import projectOne from '../api/projects/[slug].js'
import columnsH from '../api/projects/[slug]/columns.js'
import labelsH from '../api/projects/[slug]/labels.js'
import accessH from '../api/projects/[slug]/access.js'
import { TEAMS, TEAM_IDS, teamForName } from '../../lib/task-teams.js'
import categoriesH from '../api/projects/[slug]/categories.js'
import rootTasks from '../api/projects/[slug]/tasks/index.js'
import versionTasks from '../api/projects/[slug]/versions/[version]/tasks/index.js'
import rootTask from '../api/projects/[slug]/tasks/[taskId].js'
import versionTask from '../api/projects/[slug]/versions/[version]/tasks/[taskId].js'
import rootHistory from '../api/projects/[slug]/tasks/[taskId]/history.js'
import versionHistory from '../api/projects/[slug]/versions/[version]/tasks/[taskId]/history.js'
import myTasksH from '../api/my-tasks.js'
import qaH from '../api/projects/[slug]/qa.js'
import sprintH from '../api/projects/[slug]/sprint.js'
import epicsH from '../api/projects/[slug]/epics/index.js'
import epicOne from '../api/projects/[slug]/epics/[id].js'
import moveStoryH from '../api/projects/[slug]/move-story.js'
import { epicIdsOf } from '../../lib/epic-ids.js'
import dashboardH from '../api/projects/[slug]/dashboard.js'
import teamsH from '../api/teams.js'
import personH from '../api/people/[name].js'
import notificationsH from '../api/notifications/index.js'
import notificationOne from '../api/notifications/[id].js'
import taskSearchH from '../api/projects/[slug]/task-search.js'

class ToolError extends Error {}

const LIMIT_MAX = 200
const names = list => (Array.isArray(list) ? list : []).map(a => (typeof a === 'object' ? a?.name : a)).filter(Boolean)
const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s || '')

// One tools/call = one context: caches the project list and each project's task index.
function context(user) {
  const cache = new Map()
  async function call(handler, { method = 'GET', query = {}, body } = {}) {
    const r = await runHandler(handler, { method, query, body, user })
    if (r.status >= 400) {
      const msg = (r.json && typeof r.json === 'object' && r.json.error) || (typeof r.json === 'string' && r.json) || `Request failed (${r.status})`
      throw new ToolError(r.status === 403 ? `Not allowed: ${msg}` : msg)
    }
    return r.json
  }
  async function once(key, fn) {
    if (!cache.has(key)) cache.set(key, fn())
    return cache.get(key)
  }
  const projects = () => once('projects', () => call(projectsIndex))
  async function project(slug) {
    if (typeof slug !== 'string' || !slug) throw new ToolError('`project` is required (a slug from list_projects).')
    const list = await projects()
    const p = list.find(x => x.slug === slug) || list.find(x => (x.name || '').toLowerCase() === slug.toLowerCase())
    if (!p) throw new ToolError(`No visible project "${slug}". Use list_projects.`)
    return p
  }
  // Search / lookups run on the server (lib/task-search.js via the task-search route):
  // only matching rows come back, never the whole project.
  const search = (slug, query) => call(taskSearchH, { query: { slug, ...query } })
  function keyOf(p, t) {
    if (t.seq == null) return t.number ? `#${t.number}` : t.id
    return p.taskPrefix ? `${p.taskPrefix}-${t.seq}` : `#${t.seq}`
  }
  // "ENG-123", "#123", "123" or a task id → { task (row), version } — one server lookup.
  async function resolve(slug, ref) {
    if (ref == null || ref === '') throw new ToolError('`task` is required (key like ENG-123, or a task id).')
    const p = await project(slug)
    const s = String(ref).trim()
    const t = (await once(`ref:${p.slug}:${s}`, () => search(p.slug, { ref: s }))).items[0]
    if (!t) throw new ToolError(`Task "${s}" not found in ${p.slug}.`)
    return { p, t, version: t.version || null }
  }
  return { call, project, projects, search, resolve, keyOf }
}

// `teams` (ids or names) — or the legacy `labelIds` — → team ids; null when neither given.
function teamArg(a) {
  const raw = Array.isArray(a.teams) ? a.teams : Array.isArray(a.labelIds) ? a.labelIds : null
  if (!raw) return null
  const ids = [...new Set(raw.map(v => (TEAM_IDS.has(v) ? v : teamForName(v))).filter(Boolean))]
  if (raw.length && !ids.length) throw new ToolError('Unknown team. Use: frontend, backend, mobile, design, qa.')
  return ids
}

const taskHandler = v => (v ? versionTask : rootTask)
const taskQuery = (slug, t, v) => (v ? { slug, version: v, taskId: t.id } : { slug, taskId: t.id })

const teamNames = t => (t.labelIds || []).map(id => TEAMS.find(x => x.id === id)?.name).filter(Boolean)

async function getTaskFull(ctx, slug, ref) {
  const { p, t, version } = await ctx.resolve(slug, ref)
  const task = await ctx.call(taskHandler(version), { query: { ...taskQuery(p.slug, t, version), family: '1' } })
  return { p, t, version, task }
}

// ── tool definitions ────────────────────────────────────────────────────────────
const S = {
  project: { type: 'string', description: 'Project slug (from list_projects).' },
  task: { type: 'string', description: 'Task key like ENG-123, or a task id.' },
  status: { type: 'string', description: 'Status key, e.g. backlog, todo, in-progress, in-review (QA Review), need-rework, blocked, done, obsolete — or a custom column key from get_project. Sub-tasks take only todo, in-progress, in-review (a teammate\'s check, not QA), done, obsolete.' },
  priority: { type: 'string', enum: ['low', 'medium', 'high'] },
  assignees: { type: 'array', items: { type: 'string' }, description: 'Display names of people added in the task manager, as shown in the app — any other name is refused.' },
  date: { type: 'string', description: 'YYYY-MM-DD' },
  teams: { type: 'array', items: { type: 'string', enum: ['frontend', 'backend', 'mobile', 'design', 'qa'] }, description: 'Team(s) doing the work (optional): frontend, backend, mobile, design, qa.' },
  points: { type: 'number', description: 'Fibonacci: 1, 2, 3, 5, 8, 13. A story needs points before it moves past To do (Backlog / To Do / Obsolete are open without).' },
  hours: { type: 'number', description: 'Sub-tasks only: expected hours, above 0 up to 200 (0.5 = 30 minutes). Optional while Not started; required before the sub-task can be in-progress or done. Ask the person if you do not know it — never invent it.' },
}

const TOOLS = [
  {
    name: 'whoami',
    description: 'The account this token signs in as: name and role.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_, ctx, user) => ({ name: user.name, username: user.username, role: user.role || 'dev', projects: (await ctx.projects()).length }),
  },
  {
    name: 'list_projects',
    description: 'Projects this account can see.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_, ctx) => (await ctx.projects()).map(p => ({
      slug: p.slug, name: p.name, status: p.status, priority: p.priority, taskPrefix: p.taskPrefix || '',
      description: clip(p.description, 300), latestVersion: p.latestVersion || null,
    })),
  },
  {
    name: 'get_project',
    description: 'One project: description, versions (latestVersion = the default list the Tasks page shows and new stories go to), board columns (status keys and labels), teams (fixed: frontend, backend, mobile, design, qa), categories, and yourRights — what this account may do in this project (they vary per project and per person).',
    inputSchema: { type: 'object', properties: { project: S.project }, required: ['project'] },
    annotations: { readOnlyHint: true },
    run: async ({ project }, ctx) => {
      const p = await ctx.project(project)
      const soft = h => ctx.call(h, { query: { slug: p.slug } }).catch(() => null)
      const [rec, columns, labels, categories, access] = await Promise.all([ctx.call(projectOne, { query: { slug: p.slug, slim: '1' } }), soft(columnsH), soft(labelsH), soft(categoriesH), soft(accessH)])
      const eff = new Set(Array.isArray(access?.effective) ? access.effective : [])
      return {
        slug: p.slug, name: rec.name, description: rec.description || '', status: rec.status, priority: rec.priority,
        taskPrefix: rec.taskPrefix || '', members: rec.members || [],
        versions: (rec.versions || []).map(v => (typeof v === 'object' ? v.version || v.tag || v.id : v)),
        latestVersion: rec.latestVersion || null,
        columns: (Array.isArray(columns) ? columns : columns?.columns || []).map(c => ({ status: c.status, label: c.label })),
        teams: (Array.isArray(labels) ? labels : []).map(l => ({ id: l.id, name: l.name })),
        categories: (Array.isArray(categories) ? categories : categories?.categories || []).map(c => ({ id: c.id, name: c.name })),
        yourRights: access ? {
          addStories: eff.has('story:create'), addSubtasks: eff.has('task:create'), editTasks: eff.has('task:update'),
          planSprints: eff.has('project:update') || eff.has('sprint:plan'), manageSprints: eff.has('project:update'), qaReview: eff.has('qa:review'),
        } : null,
      }
    },
  },
  {
    name: 'search_tasks',
    description: 'Find tasks in a project. Default scope by role: Dev / Designer / QA — their own tasks; Team lead / Design lead / Manager — themselves and their team; Admin / Super admin — everyone. Pass assignee "all" for everyone\'s, "me" for only yours, or a person\'s name (sub-tasks of a `parent` story are always everyone\'s). Filters combine (AND). Archived tasks are skipped; obsolete and done are included unless filtered out. `othersMatching` = how many tasks the default hid; `nextCursor` = more results (pass it as cursor).',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project,
        query: { type: 'string', description: 'Words that must all appear in the title (or the key).' },
        status: { type: 'array', items: { type: 'string' }, description: 'Only these statuses.' },
        open_only: { type: 'boolean', description: 'Skip done and obsolete.' },
        kind: { type: 'string', enum: ['story', 'subtask', 'any'] },
        assignee: { type: 'string', description: 'Omit for the role default (own / team / everyone). "me" = only this account, "all" = everyone, or a display name.' },
        parent: { type: 'string', description: 'Only sub-tasks of this story (key or id).' },
        epic: { type: 'string', description: 'Epic id (from list_epics) — stories in it (a story may be in several epics).' },
        version: { type: 'string', description: 'Only this PRD version\'s list ("latest" = the project\'s latest version). Omit to search every version.' },
        sort: { type: 'string', enum: ['order', 'updated', 'created', 'due', 'priority'], description: 'Default: list order. updated/created = newest first, due = soonest first.' },
        limit: { type: 'number', description: `Default 50, max ${LIMIT_MAX}.` },
        cursor: { type: 'string', description: 'nextCursor from the previous page.' },
      },
      required: ['project'],
    },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      const p = await ctx.project(a.project)
      // Filtering, scope, sort and paging all happen on the server (lib/task-search.js).
      const d = await ctx.search(p.slug, {
        q: a.query || undefined,
        status: Array.isArray(a.status) && a.status.length ? a.status.join(',') : undefined,
        open: a.open_only ? '1' : undefined,
        kind: a.kind && a.kind !== 'any' ? a.kind : undefined,
        assignee: a.assignee || undefined,
        parent: a.parent || undefined,
        epic: a.epic || undefined,
        version: a.version || undefined,
        sort: a.sort || undefined,
        limit: a.limit != null ? String(a.limit) : undefined,
        cursor: a.cursor || undefined,
      })
      return {
        scope: d.scope,
        total: d.total,
        shown: d.items.length,
        ...(d.othersMatching != null ? { othersMatching: d.othersMatching } : {}),
        ...(d.nextCursor ? { nextCursor: d.nextCursor } : {}),
        tasks: d.items.map(t => ({
          key: t.key, id: t.id, version: t.version, title: t.title, kind: t.kind, status: t.status,
          priority: t.priority, points: t.points, hours: t.hours, assignees: t.assignees, dueDate: t.dueDate,
          parent: t.parent ? { key: t.parent.key, title: t.parent.title } : null, epicIds: t.epicIds, teams: t.teams,
        })),
      }
    },
  },
  {
    name: 'get_task',
    description: 'One task in full: description, user story, acceptance criteria (with ids), checklist, recent comments, its story and sub-tasks, teams, and the open sprint it is in (a sub-task is in its story\'s sprint).',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task }, required: ['project', 'task'] },
    annotations: { readOnlyHint: true },
    run: async ({ project, task }, ctx) => {
      const { p, version, task: t } = await getTaskFull(ctx, project, task)
      const fam = t.family || {}
      // Ancestors run parent → root; the story is the last one (or the task itself).
      const rootId = (fam.ancestors || []).length ? fam.ancestors[fam.ancestors.length - 1].id : t.id
      const sp = await ctx.call(sprintH, { query: { slug: p.slug, slim: '1' } }).catch(() => null)
      const inSprint = (sp?.sprints || []).find(s => s.status !== 'completed' && (s.storyIds || []).includes(rootId))
      const slim = x => ({ key: ctx.keyOf(p, x), id: x.id, title: x.title, status: x.status, ...(x.parentId ? { hours: x.hours ?? null } : {}), assignees: names(x.assignees) })
      return {
        key: ctx.keyOf(p, t), id: t.id, version, title: t.title, kind: t.parentId ? 'subtask' : 'story',
        status: t.status, priority: t.priority, points: t.points ?? null, hours: t.parentId ? (t.hours ?? null) : (fam.hours || null), assignees: names(t.assignees),
        startDate: t.startDate || null, dueDate: t.dueDate || null, epicIds: epicIdsOf(t), category: t.category || null,
        teams: teamNames(t), sprint: inSprint ? { id: inSprint.id, name: inSprint.name, status: inSprint.status } : null,
        assignedBy: t.assignedBy || null, archived: !!t.archived, description: t.description || '', userStory: t.userStory || null,
        acceptance: (t.acceptance || []).map(c => ({ id: c.id, text: c.text, done: !!c.done })),
        checklist: (t.checklist || []).map(c => ({ id: c.id, text: c.text, done: !!c.done })),
        qa: t.qa ? { state: t.qa.state, rounds: t.qa.rounds || 0, note: t.qa.note || null, devPass: !!t.qa.devPass } : null,
        comments: (t.updates || []).slice(-20).map(u => ({ author: u.author, at: u.createdAt, text: u.text })),
        story: (fam.ancestors || []).length ? slim(fam.ancestors[0]) : null,
        subtasks: (fam.children || []).map(slim),
      }
    },
  },
  {
    name: 'create_task',
    description: 'Create a story, or a sub-task under `parent` (a sub-task needs `hours` only to start or finish). Adding a story needs the project\'s "Add user stories" permission (by default leads and QA); others add sub-tasks only. A new story starts in backlog unless a status is given.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project, title: { type: 'string' }, parent: { type: 'string', description: 'Story key/id — makes this a sub-task.' },
        version: { type: 'string', description: 'PRD version for a new story (default / "latest": the project\'s latest version). A sub-task always goes in its story\'s list.' },
        description: { type: 'string' }, status: S.status, priority: S.priority, assignees: S.assignees,
        startDate: S.date, dueDate: S.date, points: S.points, hours: S.hours,
        teams: S.teams, category: { type: 'string', description: 'Category id.' },
        epicIds: { type: 'array', items: { type: 'string' }, description: 'Stories only: epic ids (from list_epics). A story may be in several epics.' },
        userStory: { type: 'object', properties: { role: { type: 'string' }, goal: { type: 'string' }, benefit: { type: 'string' } }, description: 'Stories only: As a <role> I want <goal> so that <benefit>.' },
        acceptance: { type: 'array', items: { type: 'string' }, description: 'Stories only: acceptance criteria.' },
      },
      required: ['project', 'title'],
    },
    run: async (a, ctx) => {
      const p = await ctx.project(a.project)
      let version = a.version && a.version !== 'latest' ? a.version : null
      let parentId = null
      if (a.parent) { const r = await ctx.resolve(p.slug, a.parent); parentId = r.t.id; version = r.version }
      const body = { title: String(a.title || '').trim() }
      if (!body.title) throw new ToolError('`title` is required.')
      if (parentId) body.parentId = parentId
      for (const k of ['description', 'status', 'priority', 'startDate', 'dueDate', 'points', 'hours', 'category', 'userStory']) if (a[k] != null) body[k] = a[k]
      if (Array.isArray(a.epicIds)) body.epicIds = a.epicIds
      else if (typeof a.epicId === 'string' && a.epicId) body.epicIds = [a.epicId]
      if (Array.isArray(a.assignees)) body.assignees = a.assignees
      { const ids = teamArg(a); if (ids) body.labelIds = ids }
      if (Array.isArray(a.acceptance)) body.acceptance = a.acceptance.map(text => ({ text: String(text) }))
      const created = await ctx.call(version ? versionTasks : rootTasks, { method: 'POST', query: version ? { slug: p.slug, version } : { slug: p.slug }, body })
      const t = created?.task || created
      return { created: true, key: ctx.keyOf(p, t), id: t.id, version: created?.version ?? version, title: t.title, status: t.status }
    },
  },
  {
    name: 'update_task',
    description: 'Edit a task\'s fields. Send only what changes. To change status use set_status; to comment use add_comment.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project, task: S.task, title: { type: 'string' }, description: { type: 'string' },
        priority: S.priority, assignees: S.assignees, startDate: S.date, dueDate: S.date, points: S.points, hours: S.hours,
        teams: S.teams, category: { type: 'string' },
        epicIds: { type: 'array', items: { type: 'string' }, description: 'Stories only: the full list of epics (replaces it). To add/remove one, use link_epic.' },
        userStory: { type: 'object', properties: { role: { type: 'string' }, goal: { type: 'string' }, benefit: { type: 'string' } } },
      },
      required: ['project', 'task'],
    },
    run: async (a, ctx) => {
      const { p, t, version } = await ctx.resolve(a.project, a.task)
      const body = {}
      for (const k of ['title', 'description', 'priority', 'startDate', 'dueDate', 'points', 'hours', 'category', 'userStory']) if (a[k] !== undefined) body[k] = a[k]
      if (Array.isArray(a.assignees)) body.assignees = a.assignees
      { const ids = teamArg(a); if (ids) body.labelIds = ids }
      if (Array.isArray(a.epicIds)) body.epicIds = a.epicIds
      if (!Object.keys(body).length) throw new ToolError('Nothing to change.')
      const out = await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body })
      return { updated: true, key: ctx.keyOf(p, t), changed: Object.keys(body), status: out?.status ?? t.status }
    },
  },
  {
    name: 'set_status',
    description: 'Move a task to a status. The app\'s rules apply: moving a story to in-review hands it to QA (refused while any of its sub-tasks is not Done or Obsolete); Done/Rework on a story are usually QA verdicts (use qa_verdict); a story moved to done or obsolete closes its open sub-tasks (Done is refused while one of them has no hours). A sub-task without hours cannot start or finish — pass `hours` along with the status.',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, status: S.status, hours: S.hours }, required: ['project', 'task', 'status'] },
    run: async ({ project, task, status, hours }, ctx) => {
      const { p, t, version } = await ctx.resolve(project, task)
      if (!status) throw new ToolError('`status` is required.')
      await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body: { status, ...(hours != null ? { hours } : {}) } })
      return { key: ctx.keyOf(p, t), from: t.status, to: status }
    },
  },
  {
    name: 'add_comment',
    description: 'Post a comment on a task (as this account).',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, text: { type: 'string' } }, required: ['project', 'task', 'text'] },
    run: async ({ project, task, text }, ctx, user) => {
      const body = String(text || '').trim()
      if (!body) throw new ToolError('`text` is required.')
      const { p, t, version, task: full } = await getTaskFull(ctx, project, task)
      const prev = Array.isArray(full.updates) ? full.updates : []
      const comment = { id: `upd-${Date.now()}`, text: body.slice(0, 5000), author: user.name, mentions: [], createdAt: new Date().toISOString() }
      await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body: { updates: [...prev, comment] } })
      return { commented: true, key: ctx.keyOf(p, t) }
    },
  },
  {
    name: 'tick_acceptance',
    description: 'Mark a story\'s acceptance criterion met or unmet. Pick it by `criterion_id` (from get_task) or 1-based `index`.',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, criterion_id: { type: 'string' }, index: { type: 'number' }, done: { type: 'boolean' } }, required: ['project', 'task', 'done'] },
    run: async (a, ctx) => {
      const { p, t, version, task: full } = await getTaskFull(ctx, a.project, a.task)
      const list = Array.isArray(full.acceptance) ? full.acceptance : []
      const at = a.criterion_id ? list.findIndex(c => c.id === a.criterion_id) : (Number(a.index) || 0) - 1
      if (at < 0 || at >= list.length) throw new ToolError(`No such criterion. This task has ${list.length}.`)
      const next = list.map((c, i) => (i === at ? { ...c, done: !!a.done } : c))
      await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body: { acceptance: next } })
      return { key: ctx.keyOf(p, t), criterion: list[at].text, done: !!a.done, met: next.filter(c => c.done).length, total: next.length }
    },
  },
  {
    name: 'move_story_version',
    description: 'Move a story (with all its sub-tasks) to another PRD version of the same project. Stories only; team lead, manager or admin. Its key, sprint, epics and comments stay.',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, to_version: { type: 'string', description: 'Target version (from get_project), or "latest".' } }, required: ['project', 'task', 'to_version'] },
    run: async ({ project, task, to_version }, ctx) => {
      const { p, t, version } = await ctx.resolve(project, task)
      if (t.parentId) throw new ToolError('Only a story can move to another version — sub-tasks go with their story.')
      const to = to_version === 'latest' ? p.latestVersion : to_version
      if (!to) throw new ToolError('`to_version` is required (a version from get_project).')
      const out = await ctx.call(moveStoryH, { method: 'POST', query: { slug: p.slug }, body: { taskId: t.id, fromVersion: version || null, toVersion: to } })
      return { moved: true, key: ctx.keyOf(p, t), from: version || null, to: out?.version ?? null, tasksMoved: out?.count }
    },
  },
  {
    name: 'tag_team',
    description: 'Add a team to a task (it keeps its other teams — a task may have several), or take one off (remove: true). Teams are fixed: frontend, backend, mobile, design, qa. To replace the whole list use update_task with teams. Needs the right to edit tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project, task: S.task,
        team: { type: 'string', description: 'frontend, backend, mobile, design or qa (a name like "Frontend" works too).' },
        remove: { type: 'boolean', description: 'Take this team off instead of adding it.' },
      },
      required: ['project', 'task', 'team'],
    },
    run: async ({ project, task, team, remove }, ctx) => {
      const id = TEAM_IDS.has(team) ? team : teamForName(team)
      if (!id) throw new ToolError('Unknown team. Use: frontend, backend, mobile, design, qa.')
      const { p, t, version, task: full } = await getTaskFull(ctx, project, task)
      const current = Array.isArray(full.labelIds) ? full.labelIds.filter(x => TEAM_IDS.has(x)) : []
      const next = remove ? current.filter(x => x !== id) : [...new Set([...current, id])]
      if (JSON.stringify(next) === JSON.stringify(current)) return { key: ctx.keyOf(p, t), teams: teamNames(full), changed: false }
      const out = await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body: { labelIds: next } })
      return { key: ctx.keyOf(p, t), teams: teamNames(out && out.labelIds ? out : { labelIds: next }), changed: true }
    },
  },
  {
    name: 'link_epic',
    description: 'Add a story to an epic (it keeps its other epics — a story may be in several), take it out of one (remove: true), or out of every epic (epic_id null). Stories only.',
    inputSchema: {
      type: 'object',
      properties: { project: S.project, task: S.task, epic_id: { type: ['string', 'null'] }, remove: { type: 'boolean', description: 'Take the story out of this epic instead of adding it.' } },
      required: ['project', 'task', 'epic_id'],
    },
    run: async ({ project, task, epic_id, remove }, ctx) => {
      const { p, t, version } = await ctx.resolve(project, task)
      if (t.parentId) throw new ToolError('Only stories belong to an epic — a sub-task follows its story.')
      const current = epicIdsOf(await ctx.call(taskHandler(version), { query: taskQuery(p.slug, t, version) }))
      const next = !epic_id ? [] : remove ? current.filter(x => x !== epic_id) : [...new Set([...current, epic_id])]
      await ctx.call(taskHandler(version), { method: 'PUT', query: taskQuery(p.slug, t, version), body: { epicIds: next } })
      return { key: ctx.keyOf(p, t), epicIds: next }
    },
  },
  {
    name: 'task_history',
    description: 'Change history of a task (who changed what, when).',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, limit: { type: 'number' } }, required: ['project', 'task'] },
    annotations: { readOnlyHint: true },
    run: async ({ project, task, limit }, ctx) => {
      const { p, t, version } = await ctx.resolve(project, task)
      const h = await ctx.call(version ? versionHistory : rootHistory, { query: taskQuery(p.slug, t, version) })
      const list = Array.isArray(h) ? h : h?.history || []
      return list.slice(0, Math.min(Number(limit) || 30, 100)).map(e => ({ at: e.timestamp, by: e.actor?.name || null, action: e.action, changes: (e.changes || []).map(c => `${c.label || c.field}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`) }))
    },
  },
  {
    name: 'my_tasks',
    description: 'Tasks assigned to this account across projects (view "mine"), or to the people who report to it (view "team"). Open work plus done in the last 30 days.',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['mine', 'team'] },
        phase: { type: 'string', enum: ['progress', 'todo', 'review', 'done', 'open'], description: 'progress = in progress/blocked/rework; todo = backlog/todo/up-next; review = QA columns; done = last 30 days; open = all open (default).' },
        project: { type: 'string' }, person: { type: 'string', description: 'Team view: one person.' },
        query: { type: 'string', description: 'Words that must all appear in the key or title.' },
        limit: { type: 'number', description: `Default 50, max ${LIMIT_MAX}.` },
        cursor: { type: 'string', description: 'nextCursor from the previous page.' },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      // Tab, project, person, words and paging are filtered on the server (/api/my-tasks).
      const d = await ctx.call(myTasksH, { query: {
        ...(a.view === 'team' ? { view: 'team' } : {}),
        tab: a.phase || 'open',
        ...(a.project ? { project: a.project } : {}),
        ...(a.person ? { person: a.person } : {}),
        ...(a.query ? { q: a.query } : {}),
        limit: String(Math.min(Math.max(Number(a.limit) || 50, 1), LIMIT_MAX)),
        ...(a.cursor ? { cursor: a.cursor } : {}),
      } })
      return {
        total: d.total,
        ...(d.nextCursor ? { nextCursor: d.nextCursor } : {}),
        team: a.view === 'team' ? (d.team || []).map(m => ({ name: m.name, role: m.role, lead: m.lead })) : undefined,
        tasks: d.items.map(i => ({
          key: i.key, id: i.id, project: i.project, version: i.version || null,
          title: i.title, kind: i.isStory ? 'story' : 'subtask', status: i.status, priority: i.priority || null, points: i.points ?? null, ...(i.isStory ? {} : { hours: i.hours ?? null }),
          dueDate: i.dueDate || null, assignees: i.assignees, story: i.story?.title || null, qaNote: i.qaNote || null, doneAt: i.doneAt || undefined,
        })),
      }
    },
  },
  {
    name: 'qa_queue',
    description: 'The QA board: stories waiting for QA, `tasks` = sub-tasks in in-review (view only, no verdict), stories dev-passed, sent back, and passed (14 days). Each list returns its first `limit` cards (default 25) and `counts` has every list\'s full size; pass one `list` with `cursor` (its nextCursor) for more, `query` / `person` to filter.',
    inputSchema: { type: 'object', properties: {
      project: S.project, list: { type: 'string', enum: ['review', 'tasks', 'devPassed', 'rework', 'passed', 'all'] },
      query: { type: 'string' }, person: { type: 'string' },
      limit: { type: 'number', description: `Cards per list. Default 25, max ${LIMIT_MAX}.` },
      cursor: { type: 'string', description: 'nextCursor of a single list.' },
    }, required: ['project'] },
    annotations: { readOnlyHint: true },
    run: async ({ project, list = 'all', query, person, limit, cursor }, ctx) => {
      const p = await ctx.project(project)
      const card = c => ({ key: ctx.keyOf(p, c), id: c.id, version: c.version || null, title: c.title, status: c.status, assignees: c.assignees, acceptance: `${c.acceptanceMet ?? 0}/${c.acceptanceTotal ?? 0}`, subtasks: c.subtasks ? `${c.subtasks.done}/${c.subtasks.total}` : undefined, rounds: c.qa?.rounds || 0, note: c.qa?.note || undefined, story: c.story?.title })
      const n = String(Math.min(Math.max(Number(limit) || 25, 1), LIMIT_MAX))
      const keys = list === 'all' ? ['review', 'tasks', 'devPassed', 'rework', 'passed'] : [list]
      // One filtered page per list, cut on the server (lib/qa-filter.js).
      const pages = await Promise.all(keys.map(k => ctx.call(qaH, { query: {
        slug: p.slug, tab: k, limit: n, ...(query ? { q: query } : {}), ...(person ? { person } : {}), ...(cursor && keys.length === 1 ? { cursor } : {}),
      } })))
      const out = { canReview: !!pages[0]?.canReview, counts: pages[0]?.counts || {} }
      keys.forEach((k, i) => {
        out[k] = (pages[i].items || []).map(card)
        if (pages[i].nextCursor) out[`${k}NextCursor`] = pages[i].nextCursor
      })
      return out
    },
  },
  {
    name: 'qa_verdict',
    description: 'QA verdict on a story in QA Review: pass (→ Done, closes open sub-tasks), dev-pass (passed on the dev environment, stays in review), rework (→ Rework with a required note). Needs the qa:review permission.',
    inputSchema: { type: 'object', properties: { project: S.project, task: S.task, verdict: { type: 'string', enum: ['pass', 'dev-pass', 'rework'] }, note: { type: 'string' }, allow_unmet: { type: 'boolean', description: 'Pass even with unmet acceptance criteria.' } }, required: ['project', 'task', 'verdict'] },
    run: async (a, ctx) => {
      const { p, t, version } = await ctx.resolve(a.project, a.task)
      const r = await ctx.call(qaH, { method: 'POST', query: { slug: p.slug }, body: { taskId: t.id, version, verdict: a.verdict, note: a.note || '', allowUnmet: a.allow_unmet === true } })
      return { key: ctx.keyOf(p, t), ...r }
    },
  },
  {
    name: 'list_sprints',
    description: 'Sprints of a project (planned, active, completed) with their stories.',
    inputSchema: { type: 'object', properties: { project: S.project, status: { type: 'string', enum: ['planned', 'active', 'completed', 'open', 'all'] } }, required: ['project'] },
    annotations: { readOnlyHint: true },
    run: async ({ project, status = 'open' }, ctx) => {
      const p = await ctx.project(project)
      const d = await ctx.call(sprintH, { query: { slug: p.slug } })
      const storyIds = [...new Set((d.sprints || []).flatMap(sp => sp.storyIds || []))]
      const rows = []
      for (let i = 0; i < storyIds.length; i += 200) rows.push(...(await ctx.search(p.slug, { ids: storyIds.slice(i, i + 200).join(','), limit: '200' })).items)
      const byId = new Map(rows.map(t => [t.id, t]))
      const keep = s => status === 'all' || (status === 'open' ? s.status !== 'completed' : s.status === status)
      return {
        canManage: !!d.canManage,
        sprints: (d.sprints || []).filter(keep).map(s => ({
          id: s.id, name: s.name, status: s.status, startDate: s.startDate, endDate: s.endDate, goal: s.goal || '', description: clip(s.description, 500),
          stories: (s.storyIds || []).map(id => byId.get(id)).filter(Boolean).map(t => ({ key: t.key, title: t.title, status: t.status, points: t.points ?? null })),
        })),
      }
    },
  },
  {
    name: 'plan_sprint',
    description: 'Add stories to a sprint or remove them (needs "Add stories to sprints" — QA and leads by default — or project:update). Sub-tasks ride along with their story. Adding a story that is in another open sprint moves it here.',
    inputSchema: { type: 'object', properties: { project: S.project, sprint_id: { type: 'string' }, action: { type: 'string', enum: ['add', 'remove'] }, stories: { type: 'array', items: { type: 'string' }, description: 'Story keys or ids.' } }, required: ['project', 'sprint_id', 'action', 'stories'] },
    run: async (a, ctx) => {
      const p = await ctx.project(a.project)
      const ids = []
      for (const s of a.stories || []) { const r = await ctx.resolve(p.slug, s); if (r.t.parentId) throw new ToolError(`${s} is a sub-task — sprints plan stories.`); ids.push(r.t.id) }
      if (!ids.length) throw new ToolError('`stories` is empty.')
      await ctx.call(sprintH, { method: 'PATCH', query: { slug: p.slug, id: a.sprint_id }, body: { action: a.action === 'remove' ? 'removeStories' : 'addStories', storyIds: ids } })
      return { sprint: a.sprint_id, [a.action === 'remove' ? 'removed' : 'added']: ids.length }
    },
  },
  {
    name: 'update_sprint',
    description: 'Edit a sprint\'s details (needs project:update: team lead, manager or admin). Send only what changes.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project, sprint_id: { type: 'string', description: 'From list_sprints.' },
        name: { type: 'string' }, goal: { type: 'string', description: 'The one outcome the sprint must deliver (max 500).' },
        description: { type: 'string', description: 'Scope / notes (max 4000).' },
        startDate: S.date, endDate: S.date, capacityPoints: { type: ['number', 'null'] },
      },
      required: ['project', 'sprint_id'],
    },
    run: async (a, ctx) => {
      const p = await ctx.project(a.project)
      const body = {}
      for (const k of ['name', 'goal', 'description', 'startDate', 'endDate', 'capacityPoints']) if (a[k] !== undefined) body[k] = a[k]
      if (!Object.keys(body).length) throw new ToolError('Nothing to change.')
      const s = await ctx.call(sprintH, { method: 'PUT', query: { slug: p.slug, id: a.sprint_id }, body })
      return { updated: true, id: s.id, name: s.name, goal: s.goal || '', description: clip(s.description, 500), startDate: s.startDate, endDate: s.endDate, capacityPoints: s.capacityPoints ?? null }
    },
  },
  {
    name: 'list_epics',
    description: 'Epics of a project with progress.',
    inputSchema: { type: 'object', properties: { project: S.project }, required: ['project'] },
    annotations: { readOnlyHint: true },
    run: async ({ project }, ctx) => {
      const p = await ctx.project(project)
      const d = await ctx.call(epicsH, { query: { slug: p.slug } })
      return (d.epics || []).map(e => ({ id: e.id, name: e.name, status: e.status, owner: e.owner || null, targetDate: e.targetDate || null, description: clip(e.description, 300), progress: e.progress || undefined }))
    },
  },
  {
    name: 'create_epic',
    description: 'Create an epic in a project (needs the project-edit right: team lead, manager or admin). Then put stories in it with link_epic.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project,
        name: { type: 'string', description: 'Epic name (max 120 chars).' },
        description: { type: 'string' },
        status: { type: 'string', enum: ['planned', 'in-progress', 'done'], description: 'Default planned.' },
        owner: { type: 'string', description: 'Display name of the owner.' },
        startDate: { type: 'string', description: 'YYYY-MM-DD' },
        targetDate: { type: 'string', description: 'YYYY-MM-DD, not before startDate.' },
        color: { type: 'string', description: '#rrggbb' },
      },
      required: ['project', 'name'],
    },
    run: async ({ project, ...fields }, ctx) => {
      const p = await ctx.project(project)
      const e = await ctx.call(epicsH, { method: 'POST', query: { slug: p.slug }, body: fields })
      return { id: e.id, name: e.name, status: e.status, owner: e.owner || null, startDate: e.startDate || null, targetDate: e.targetDate || null }
    },
  },
  {
    name: 'update_epic',
    description: 'Edit an epic: name, description, status, owner, dates, colour. Only the fields sent change. Same right as create_epic. Deleting an epic is not available here.',
    inputSchema: {
      type: 'object',
      properties: {
        project: S.project,
        epic_id: { type: 'string', description: 'From list_epics.' },
        name: { type: 'string' }, description: { type: 'string' },
        status: { type: 'string', enum: ['planned', 'in-progress', 'done'] },
        owner: { type: ['string', 'null'] }, startDate: { type: ['string', 'null'] }, targetDate: { type: ['string', 'null'] },
        color: { type: 'string' },
      },
      required: ['project', 'epic_id'],
    },
    run: async ({ project, epic_id, ...fields }, ctx) => {
      if (!Object.keys(fields).length) throw new ToolError('Send at least one field to change.')
      const p = await ctx.project(project)
      const e = await ctx.call(epicOne, { method: 'PUT', query: { slug: p.slug, id: String(epic_id) }, body: fields })
      return { id: e.id, name: e.name, status: e.status, owner: e.owner || null, startDate: e.startDate || null, targetDate: e.targetDate || null }
    },
  },
  {
    name: 'project_insights',
    description: 'Project Insights: progress, sprint, QA, workload and epic numbers (the Insights page data).',
    inputSchema: { type: 'object', properties: { project: S.project }, required: ['project'] },
    annotations: { readOnlyHint: true },
    run: async ({ project }, ctx) => {
      const p = await ctx.project(project)
      return ctx.call(dashboardH, { query: { slug: p.slug } })
    },
  },
  {
    name: 'list_teams',
    description: 'Teams this account can see (as a lead, manager or admin) with member stats.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_, ctx) => ctx.call(teamsH),
  },
  {
    name: 'person_stats',
    description: 'A person\'s performance page: open/overdue, done in 30 days, on-time rate, QA first pass, cycle time. Self always; others if you lead them or are a manager/admin.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', description: 'Display name; "me" = this account.' },
      days: { type: 'number', enum: [7, 30, 90], description: 'Window for the "done" numbers. Default 30.' },
      limit: { type: 'number', description: 'Open / done tasks listed. Default 15, max 100 (totals are always complete).' },
    }, required: ['name'] },
    annotations: { readOnlyHint: true },
    run: async ({ name, days, limit }, ctx, user) => {
      const d = await ctx.call(personH, { query: { name: name === 'me' ? user.name : name, ...(days ? { days: String(days) } : {}) } })
      const n = Math.min(Math.max(Number(limit) || 15, 1), 100)
      const slim = t => ({ id: t.id, seq: t.seq ?? null, project: t.project, title: t.title, status: t.status, dueDate: t.dueDate || null, doneAt: t.doneAt || undefined })
      const done = Array.isArray(d.done) ? d.done : []
      return {
        ...d, projects: undefined,
        open: (d.open || []).slice(0, n).map(slim), openTotal: d.openTotal ?? (d.open || []).length,
        done: done.slice(0, n).map(slim), doneListed: Math.min(n, done.length), doneTotal: done.length,
      }
    },
  },
  {
    name: 'notifications',
    description: 'This account\'s notifications, newest first.',
    inputSchema: { type: 'object', properties: { unread_only: { type: 'boolean' }, limit: { type: 'number' } } },
    annotations: { readOnlyHint: true },
    run: async ({ unread_only, limit }, ctx) => {
      const d = await ctx.call(notificationsH)
      const list = Array.isArray(d) ? d : d?.notifications || []
      return list.filter(n => !unread_only || !n.read).slice(0, Math.min(Number(limit) || 30, 100))
    },
  },
  {
    name: 'mark_notifications_read',
    description: 'Mark one notification read (id), or all of them (all: true).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, all: { type: 'boolean' } } },
    run: async ({ id, all }, ctx) => {
      if (all) { await ctx.call(notificationsH, { method: 'POST' }); return { read: 'all' } }
      if (!id) throw new ToolError('Pass `id` or `all: true`.')
      await ctx.call(notificationOne, { method: 'PATCH', query: { id } })
      return { read: id }
    },
  },
]

const BY_NAME = new Map(TOOLS.map(t => [t.name, t]))

export function listTools() {
  return TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) }))
}

export function isWriteTool(name) {
  const t = BY_NAME.get(name)
  return !!t && !t.annotations?.readOnlyHint
}

// → MCP CallToolResult. A refusal from the app is a tool error the model can read,
// not a protocol error.
export async function callTool(name, args, user) {
  const tool = BY_NAME.get(name)
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool "${name}".` }], isError: true }
  try {
    const out = await tool.run(args && typeof args === 'object' ? args : {}, context(user), user)
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] }
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true }
    console.error('[mcp] tool', name, e)
    return { content: [{ type: 'text', text: 'The tool failed on the server. Try again; if it keeps failing, report it.' }], isError: true }
  }
}
