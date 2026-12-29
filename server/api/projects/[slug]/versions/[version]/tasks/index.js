const { listTasks, createTask, REPLAYED } = require('../../../../../../../lib/task-store');
const { logAudit, getAuditUser } = require('../../../../../../../lib/audit-log');
const { recordTaskCreate } = require('../../../../../../../lib/task-history-store');
const { versionExists } = require('../../../../../../../lib/task-move-version');
const { requirePermission, requireProjectAccess } = require('../../../../../../../lib/require-permission');
const { stripTasksMedia, stripTaskMedia } = require('../../../../../../../lib/task-media');
const { sendJsonCached } = require('../../../../../../../lib/etag');
const { hideOldClosed } = require('../../../../../../../lib/task-closed-filter');
const { taskPage } = require('../../../../../../../lib/task-page');
const { sanitizeAcceptance, stampAcceptance } = require('../../../../../../../lib/task-acceptance');
const { allowCreateUnder } = require('../../../../../../../lib/task-nesting');
const { requestedEpicIds, epicIdsOf } = require('../../../../../../../lib/epic-ids');
const { epicLinkError } = require('../../../../../../../lib/epic-store');
const { unknownAssigneeError } = require('../../../../../../../lib/assignee-check');
const { needsPoints, POINTS_NEEDED } = require('../../../../../../../lib/story-points');
const { newHoursProblem } = require('../../../../../../../lib/subtask-hours');
const { withCpuLog } = require('../../../../../../../lib/cpu-log');

async function handler(req, res) {
  const { slug, version } = req.query;
  if (!await requireProjectAccess(slug, req, res)) return;

  if (req.method === 'GET') {
    if (!await requirePermission('task:view', slug)(req, res)) return;
    // Attachment bytes are served by /api/projects/{slug}/media/... — see lib/task-media.js.
    // ETag'd for the same reason as the root list — see lib/etag.js.
    // ?page=1: one filtered, sorted page of stories with their subtrees — the Tasks
    // page (lib/task-page.js). Paged on the raw list, media stripped on the page only.
    if (req.query.page) {
      const out = taskPage(await listTasks(slug, version), { query: req.query, prefix: String(req.query.prefix || '') });
      out.tasks = stripTasksMedia(out.tasks, slug, version);
      return sendJsonCached(req, res, out);
    }
    // ?closedDays=N: stories closed (Done / Obsolete) more than N days ago are left out
    // with their sub-tasks (lib/task-closed-filter.js) — the Tasks page default. The
    // count goes in X-Hidden-Closed so the page can offer "Show all".
    const all = stripTasksMedia(await listTasks(slug, version), slug, version);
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
    // A typo'd version would otherwise start a task list no page ever shows.
    if (!await versionExists(slug, version)) return res.status(404).json({ error: `Version ${version} does not exist.` });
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
    if (!await allowCreateUnder(req, res, slug, version, parentId)) return;
    // Prefer a name the creator typed in the form; fall back to the logged-in user.
    let assignedBy = (req.body && typeof req.body.assignedBy === 'string' && req.body.assignedBy.trim()) || null;
    if (!assignedBy) assignedBy = getAuditUser(req)?.name || null;
    // A story can be created with its acceptance criteria already written. Authorship
    // comes from the session, never from the body — same rule as everywhere else.
    const acceptanceList = stampAcceptance(sanitizeAcceptance(acceptance), [], getAuditUser(req)?.name || null);
    let task;
    try {
      task = await createTask(slug, version, { id, title, description, status: initialStatus, priority, assignee, assignees, assignedBy, startDate, dueDate, parentId, numberOverride, labelIds, category, points, epicIds, acceptance: acceptanceList, userStory, hours });
    } catch (e) {
      if (e && e.code === 'TASK_LIST_SIZE') return res.status(507).json({ error: e.message });
      if (e && e.code === 'TASK_LOCK') return res.status(503).json({ error: e.message });
      throw e;
    }
    // A replay of a create we already committed — the audit and history entries exist.
    if (!task[REPLAYED]) {
      await logAudit(req, 'create_task', 'task', { slug, version, taskId: task.id, title, parentId });
      await recordTaskCreate(slug, version, task.id, getAuditUser(req), task);
    }
    return res.status(201).json(stripTaskMedia(task, slug, version));
  }
  res.status(405).json({ error: 'Method not allowed' });
}

export default withCpuLog(handler, '/api/projects/[slug]/versions/[version]/tasks');
