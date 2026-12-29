const { listTasks, listTasksByVersion, createTask, REPLAYED } = require('../../../../../lib/task-store');
const { isRetired } = require('../../../../../lib/obsolete');
const { logAudit, getAuditUser } = require('../../../../../lib/audit-log');
const { recordTaskCreate } = require('../../../../../lib/task-history-store');
const { requirePermission, requireProjectAccess } = require('../../../../../lib/require-permission');
const { stripTasksMedia, stripTaskMedia } = require('../../../../../lib/task-media');
const { sendJsonCached } = require('../../../../../lib/etag');
const { hideOldClosed } = require('../../../../../lib/task-closed-filter');
const { taskPage } = require('../../../../../lib/task-page');
const { sanitizeAcceptance, stampAcceptance } = require('../../../../../lib/task-acceptance');
const { allowCreateUnder } = require('../../../../../lib/task-nesting');
const { requestedEpicIds, epicIdsOf } = require('../../../../../lib/epic-ids');
const { epicLinkError } = require('../../../../../lib/epic-store');
const { unknownAssigneeError } = require('../../../../../lib/assignee-check');
const { needsPoints, POINTS_NEEDED } = require('../../../../../lib/story-points');
const { newHoursProblem } = require('../../../../../lib/subtask-hours');
const { withCpuLog } = require('../../../../../lib/cpu-log');
const { defaultVersion, foldRootList } = require('../../../../../lib/task-move-version');

async function handler(req, res) {
  const { slug, version } = req.query;
  if (!await requireProjectAccess(slug, req, res)) return;
  let v = version || null;
  // No unversioned list once the project has a version: a read or write with no
  // version goes to the latest one (lib/task-move-version.js).
  if (!v && !req.query.allVersions) {
    try { await foldRootList(slug); } catch (e) { console.error('foldRootList', slug, e && e.message); }
    v = await defaultVersion(slug);
  }

  if (req.method === 'GET') {
    if (!await requirePermission('task:view', slug)(req, res)) return;
    // Attachment bytes are served by /api/projects/{slug}/media/... — shipping them
    // inline here re-sent every image on every board load.
    //
    // ETag'd: this is the biggest payload the app returns, and reloads/tab switches
    // mostly ask for a list that has not changed. See lib/etag.js.
    // `allVersions=1` — the whole project, not one version list. Sprints are
    // project-wide (see buildTaskMap in ../sprint.js), so the sprint task picker has
    // to offer every list; asking for the default one only ever showed __root and hid
    // every task created on a version tab. Each list is stripped with its own version
    // (attachment keys are version-scoped) and stamped with it, the same shape the
    // sprint API hydrates from — `version` is what tells a caller which task route the
    // row belongs to.
    //
    // `fields=picker` trims it to what a chooser needs. The merged list is every task
    // in the project, so shipping full records (descriptions, acceptance criteria)
    // would be megabytes for a modal that renders a title and a checkbox.
    if (req.query.allVersions) {
      const groups = await listTasksByVersion(slug);
      // `roots=1` (with fields=picker): stories only — the Add task story search.
      const rootsOnly = !!req.query.roots && req.query.fields === 'picker';
      const merged = groups.flatMap(g =>
        stripTasksMedia(rootsOnly ? g.tasks.filter(t => !t.parentId && !isRetired(t)) : g.tasks, slug, g.version).map(t => ({ ...t, version: g.version })));
      const slim = req.query.fields === 'picker'
        ? merged.map(t => ({ id: t.id, seq: t.seq ?? null, number: t.number, title: t.title, parentId: t.parentId, status: t.status, points: t.points, epicIds: epicIdsOf(t), archived: !!t.archived, priority: t.priority, carryOver: t.carryOver || 0, version: t.version }))
        : merged;
      return sendJsonCached(req, res, slim);
    }
    // ?page=1: one filtered, sorted page of stories with their subtrees — the Tasks
    // page (lib/task-page.js). Paged on the raw list, media stripped on the page only.
    if (req.query.page) {
      const out = taskPage(await listTasks(slug, v), { query: req.query, prefix: String(req.query.prefix || '') });
      out.tasks = stripTasksMedia(out.tasks, slug, v);
      return sendJsonCached(req, res, out);
    }
    // ?closedDays=N: stories closed (Done / Obsolete) more than N days ago are left out
    // with their sub-tasks (lib/task-closed-filter.js) — the Tasks page default. The
    // count goes in X-Hidden-Closed so the page can offer "Show all".
    const all = stripTasksMedia(await listTasks(slug, v), slug, v);
    const days = Number(req.query.closedDays);
    if (days > 0) {
      const { tasks: kept, hidden } = hideOldClosed(all, days);
      res.setHeader('X-Hidden-Closed', String(hidden));
      return sendJsonCached(req, res, kept);
    }
    return sendJsonCached(req, res, all);
  }
  if (req.method === 'POST') {
    if (!await requirePermission('task:create', slug)(req, res)) return;
    const { id, title, description, status, priority, assignee, assignees, startDate, dueDate, parentId, numberOverride, labelIds, category, points, acceptance, userStory, hours } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title is required' });
    // Only people added in the task manager (lib/assignee-check.js).
    const assigneeError = await unknownAssigneeError(req.body);
    if (assigneeError) return res.status(400).json({ error: assigneeError });
    // A story can't start past To do unestimated (lib/story-points.js).
    if (needsPoints(status, { parentId, points })) return res.status(400).json({ error: POINTS_NEEDED });
    // A sub-task can't be added already started without hours (lib/subtask-hours.js).
    if (parentId) {
      const problem = newHoursProblem(status, hours);
      if (problem) return res.status(400).json({ error: problem });
    }
    const epicIds = requestedEpicIds(req.body) || [];
    const epicError = await epicLinkError(slug, epicIds, parentId);
    if (epicError) return res.status(400).json({ error: epicError });
    // A new story starts in the backlog unless the caller placed it somewhere — the
    // board's quick-add on a column does. Sub-tasks keep the old default.
    const initialStatus = status || (parentId ? undefined : 'backlog');
    // Regular users may only add children, never a story — see lib/task-nesting.js.
    if (!await allowCreateUnder(req, res, slug, v, parentId)) return;
    // Prefer a name the creator typed in the form; fall back to the logged-in user.
    let assignedBy = (req.body && typeof req.body.assignedBy === 'string' && req.body.assignedBy.trim()) || null;
    if (!assignedBy) assignedBy = getAuditUser(req)?.name || null;
    // A story can be created with its acceptance criteria already written. Authorship
    // comes from the session, never from the body — same rule as everywhere else.
    const acceptanceList = stampAcceptance(sanitizeAcceptance(acceptance), [], getAuditUser(req)?.name || null);
    let task;
    try {
      task = await createTask(slug, v, { id, title, description, status: initialStatus, priority, assignee, assignees, assignedBy, startDate, dueDate, parentId, numberOverride, labelIds, category, points, epicIds, acceptance: acceptanceList, userStory, hours });
    } catch (e) {
      // The stored list would exceed what redis accepts in one write. Report it as
      // the storage problem it is instead of an unexplained 500.
      if (e && e.code === 'TASK_LIST_SIZE') return res.status(507).json({ error: e.message });
      // Someone else is mid-write on this list. 503 keeps the item in the client's
      // write queue, which replays it — never a silent loss.
      if (e && e.code === 'TASK_LOCK') return res.status(503).json({ error: e.message });
      throw e;
    }
    // A replay of a create we already committed — the audit and history entries exist.
    if (!task[REPLAYED]) {
      await Promise.all([
        logAudit(req, 'create_task', 'task', { slug, version: v, taskId: task.id, title, parentId }),
        recordTaskCreate(slug, v, task.id, getAuditUser(req), task),
      ]);
    }
    return res.status(201).json({ ...stripTaskMedia(task, slug, v), version: v });
  }
  res.status(405).json({ error: 'Method not allowed' });
}

// The largest payload the app returns. Watch the GET's cpu= even on a 304: the list
// is parsed, renumbered, stripped, re-serialised and hashed before next decides the
// client already had it, so an unchanged board costs the same as a changed one.
export default withCpuLog(handler, '/api/projects/[slug]/tasks');
