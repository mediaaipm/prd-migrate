const { normRole, restrictedStatusesFor, isQaStatus, subtaskDoneOpen, storyObsoleteBarred, qaSelfDoneBarred } = require('../../../../../lib/roles');
const { resolveTaskVersion } = require('../../../../../lib/task-move-version');
const { getSessionUser } = require('../../../../../lib/session');
const { getTask, updateTask, deleteTask, reorderTask, moveTask, restorePositions, reorderBoard, listTasks, loadTasks } = require('../../../../../lib/task-store');
const { getTaskWithFamily } = require('../../../../../lib/task-family');
const { logAudit, getAuditUser } = require('../../../../../lib/audit-log');
const { recordTaskUpdate } = require('../../../../../lib/task-history-store');
const { notifyTaskChange } = require('../../../../../lib/notification-store');
const { requirePermission, requireProjectAccess, hasPermission, isAssignee, assigneeStatusAllowed, isPrivileged } = require('../../../../../lib/require-permission');
const { requireSuperAdmin } = require('../../../../../lib/require-superadmin');
const { getProjectMeta } = require('../../../../../lib/prd-store');
const { getEffectiveRolePolicy, isStatusRestricted } = require('../../../../../lib/role-policy');
const { stripTaskMedia, stripTasksMedia } = require('../../../../../lib/task-media');
const { sanitizeChecklist, stampChecklist } = require('../../../../../lib/task-checklist');
const { sanitizeAcceptance, stampAcceptance, acceptanceStructureIntact } = require('../../../../../lib/task-acceptance');
const { sanitizeUserStory } = require('../../../../../lib/user-story');
const { QA_STATUS, notifyQaReviewers } = require('../../../../../lib/qa-store');
const { allowReparent, moveParentId, isNestingCapped, MOVE_ERROR } = require('../../../../../lib/task-nesting');
const { requestedEpicIds } = require('../../../../../lib/epic-ids');
const { epicLinkError } = require('../../../../../lib/epic-store');
const { unknownAssigneeError } = require('../../../../../lib/assignee-check');
const { needsPoints, hasPoints, POINTS_NEEDED, POINTS_KEEP } = require('../../../../../lib/story-points');
const { reviewBlockers, subtasksOpenMessage } = require('../../../../../lib/review-gate');
const { hoursRefusal, needsHours, HOURS_NEEDED } = require('../../../../../lib/subtask-hours');

// Fields a viewer may write on a task they can open, without task:update.
// `acceptance` is here for the tick only — see the structure guard below.
const SHARED_FIELDS = new Set(['checklist', 'updates', 'acceptance']);

export default async function handler(req, res) {
  try {
    return await route(req, res);
  } catch (e) {
    // Contended task-list lock. 503 is transient for the client write queue, so the
    // mutation is replayed instead of being dropped.
    if (e && e.code === 'TASK_LOCK') return res.status(503).json({ error: e.message });
    // The stored list would exceed what redis accepts in one write.
    if (e && e.code === 'TASK_LIST_SIZE') return res.status(507).json({ error: e.message });
    throw e;
  }
}

async function route(req, res) {
  const { slug, taskId, version } = req.query;
  if (!await requireProjectAccess(slug, req, res)) return;
  // No version = an old link or a card opened before the root list was retired:
  // serve the task from whichever list holds it now (lib/task-move-version.js).
  const v = await resolveTaskVersion(slug, version || null, taskId);

  if (req.method === 'GET') {
    // ?family=1 — plus slim ancestors/children, for the in-place card (lib/task-family.js).
    if (req.query.family) {
      const found = await getTaskWithFamily(slug, v, taskId);
      if (!found) return res.status(404).json({ error: 'Not found' });
      return res.status(200).json({ ...stripTaskMedia(found.task, slug, v), family: found.family });
    }
    const task = await getTask(slug, v, taskId);
    if (!task) return res.status(404).json({ error: 'Not found' });
    return res.status(200).json(stripTaskMedia(task, slug, v));
  }
  if (req.method === 'PUT') {
    let updates = req.body || {};
    // `qa` is the QA board's record (lib/qa-store.js) — written by the verdict route only.
    if (updates && typeof updates === 'object' && 'qa' in updates) { updates = { ...updates }; delete updates.qa; }
    const before = await getTask(slug, v, taskId);
    if (!before) return res.status(404).json({ error: 'Not found' });
    // Regular users may change ONLY the status of tasks they're on (subject to the
    // project ACL). Full edits require task:update — held by subadmins/superadmin.
    // On a sub-task that includes its hours: without them it can't start (lib/subtask-hours.js).
    const statusOnly = Object.keys(updates).length > 0 && Object.keys(updates).every(k => k === 'status' || (k === 'hours' && !!before.parentId));
    // Shared surfaces: the checklist and the comment thread belong to everyone who
    // can open the card, not just to whoever may edit the task. A patch touching
    // only these needs project access, which requireProjectAccess already proved.
    const sharedOnly = Object.keys(updates).length > 0
      && Object.keys(updates).every(k => SHARED_FIELDS.has(k));
    const canEditTask = await hasPermission(req, 'task:update', slug);
    let allowed = canEditTask;
    if (!allowed && statusOnly && isAssignee(req, before)) {
      const project = await getProjectMeta(slug);
      // Done on a sub-task is open to its assignee even when the project's assignee
      // list leaves Done out (that list guards stories); a project that turns assignee
      // status changes off entirely still wins.
      allowed = !('status' in updates) || assigneeStatusAllowed(project?.taskAcl, updates.status)
        || (project?.taskAcl?.assigneeCanChangeStatus !== false && subtaskDoneOpen(updates.status, before));
    }
    if (!allowed && sharedOnly) allowed = true;
    if (!allowed) return res.status(403).json({ error: 'Permission denied: task:update' });
    const actor = getAuditUser(req)?.name || null;
    // Anyone may add to the thread; only task editors may rewrite or drop what is
    // already there. Without this a shared-surface patch could silently truncate
    // the comment history it was allowed to append to.
    if ('updates' in updates) {
      const prevComments = Array.isArray(before.updates) ? before.updates : [];
      const nextComments = Array.isArray(updates.updates) ? updates.updates : [];
      const kept = nextComments.slice(0, prevComments.length);
      const intact = prevComments.length <= nextComments.length
        && prevComments.every((u, i) => u?.id === kept[i]?.id);
      if (!canEditTask && !intact) {
        return res.status(403).json({ error: 'Existing comments cannot be edited or removed.' });
      }
      // Authorship comes from the session, never from the body.
      updates.updates = nextComments.map((u, i) => (
        i < prevComments.length && u?.id === prevComments[i]?.id ? u : { ...u, author: actor }
      ));
    }
    if ('checklist' in updates) {
      updates.checklist = stampChecklist(sanitizeChecklist(updates.checklist), before.checklist, actor);
    }
    // Acceptance criteria: authoring them is a task edit, ticking one is not.
    // Whoever verifies a story is rarely whoever wrote its criteria, so the tick
    // rides the shared path — but only when the items, their wording and their
    // order are untouched. Without that check a viewer could reword the contract
    // they are signing off. See lib/task-acceptance.js.
    if ('acceptance' in updates) {
      const nextAcceptance = sanitizeAcceptance(updates.acceptance);
      if (!canEditTask && !acceptanceStructureIntact(nextAcceptance, before.acceptance)) {
        return res.status(403).json({ error: 'Only a task editor can add, reword or remove acceptance criteria.' });
      }
      updates.acceptance = stampAcceptance(nextAcceptance, before.acceptance, actor);
    }
    // Obsolete on a story is a lead's call — whatever the project blocklist says.
    if ('status' in updates && updates.status !== before.status
        && storyObsoleteBarred(getSessionUser(req), updates.status, { parentId: 'parentId' in updates ? updates.parentId : before.parentId })) {
      return res.status(403).json({ error: 'Only a team lead, manager or admin can mark a story obsolete.' });
    }
    // QA closes stories, but not their own (lib/roles.js qaSelfDoneBarred).
    if ('status' in updates && updates.status !== before.status
        && qaSelfDoneBarred(getSessionUser(req), updates.status, {
          parentId: 'parentId' in updates ? updates.parentId : before.parentId,
          // before and after: reassigning in the same save doesn't dodge it
          assignees: [...(before.assignees || []), ...(Array.isArray(updates.assignees) ? updates.assignees : [])],
        })) {
      return res.status(403).json({ error: 'You are assigned to this story — someone else has to move it to Done.' });
    }
    // Per-project, superadmin-defined blocklist: regular users cannot move a task
    // (Done on a sub-task is always open — subtaskDoneOpen in lib/roles.js.)
    // into these statuses. Leads are exempt; a designer may set Done but never the
    // QA statuses (restrictedStatusesFor in lib/roles.js). Only a *changed* status is
    // judged, so saving a card that already sits in such a status still works.
    if ('status' in updates && updates.status !== before.status && !isPrivileged(req)
        && !subtaskDoneOpen(updates.status, { parentId: 'parentId' in updates ? updates.parentId : before.parentId })) {
      const { userRestrictedStatuses } = await getEffectiveRolePolicy(slug);
      const role = getSessionUser(req)?.role;
      const designerSkip = normRole(role) === 'designer' && isQaStatus(updates.status);
      if (designerSkip || isStatusRestricted(restrictedStatusesFor(role, userRestrictedStatuses), updates.status)) {
        return res.status(403).json({ error: designerSkip
          ? 'Design work has no QA step — move it to Done instead.'
          : `Only an admin can move a task to "${updates.status}".` });
      }
    }
    // Re-parenting is how the swimlane board moves a card between stories, so it
    // arrives here as an ordinary field. An admin may not use it to lift a task
    // back up to main-task or sub-task level — see lib/task-nesting.js.
    if ('parentId' in updates && !await allowReparent(req, res, slug, v, [{ id: taskId, parentId: updates.parentId }])) return;
    // Only a story may be linked to an epic, and only to one that exists. Judged
    // against the parent the task will have after this write.
    // The user-story statement belongs to a story; cleared to null when emptied.
    if ('userStory' in updates) {
      const parentAfter = 'parentId' in updates ? updates.parentId : before.parentId;
      updates.userStory = parentAfter ? null : sanitizeUserStory(updates.userStory);
    }
    // A story's epics (several allowed): `epicIds` replaces the list; the legacy single
    // `epicId` is read as a one-item list (lib/epic-ids.js).
    const nextEpicIds = requestedEpicIds(updates);
    if (nextEpicIds !== undefined) {
      updates = { ...updates, epicIds: nextEpicIds };
      delete updates.epicId;
      const parentAfter = 'parentId' in updates ? updates.parentId : before.parentId;
      const epicError = await epicLinkError(slug, nextEpicIds, parentAfter);
      if (epicError) return res.status(400).json({ error: epicError });
    }
    // A story must have story points before it moves past To do — for everyone, leads
    // included (lib/story-points.js). Judged on the story as it will be after this write,
    // so one save setting points and status together passes. Judged when the status
    // changes, when a sub-task becomes a story, or when a started story loses its points
    // — an old unestimated story saved with other edits is left alone.
    {
      const after = {
        parentId: 'parentId' in updates ? updates.parentId : before.parentId,
        points: 'points' in updates ? updates.points : before.points,
      };
      const statusAfter = 'status' in updates ? updates.status : before.status;
      const statusChanged = 'status' in updates && updates.status !== before.status;
      const becameStory = 'parentId' in updates && !updates.parentId && !!before.parentId;
      const pointsCleared = 'points' in updates && hasPoints(before) && !hasPoints(after);
      if ((statusChanged || becameStory || pointsCleared) && needsPoints(statusAfter, after)) {
        return res.status(400).json({ error: statusChanged || becameStory ? POINTS_NEEDED : POINTS_KEEP });
      }
    }
    // Sub-tasks carry hours — for everyone (lib/subtask-hours.js).
    {
      const refused = await hoursRefusal(updates, before, () => loadTasks(slug, v));
      if (refused) return res.status(400).json({ error: refused });
    }
    // Only people added in the task manager; names already on the task stay (lib/assignee-check.js).
    if ('assignees' in updates || 'assignee' in updates) {
      const assigneeError = await unknownAssigneeError(updates, before);
      if (assigneeError) return res.status(400).json({ error: assigneeError });
    }
    // Changing a task's display id is an admin-level action.
    if ('seq' in updates && !(await hasPermission(req, 'task:update', slug))) {
      return res.status(403).json({ error: 'Permission denied: task:update' });
    }
    // Flag/unflag the task for repeated delay reminders (see /api/cron/delayed-reminders).
    if ('dueDate' in updates) {
      updates.dueDelayed = !!(before.dueDate && updates.dueDate && new Date(updates.dueDate) > new Date(before.dueDate));
    }
    if (updates.status === 'done') updates.dueDelayed = false;
    // `points` rides through as a plain field: task-store normalises it (null when
    // blank/NaN/negative) and derives `completedAt` from the status transition, so
    // neither can be dictated by the request body.
    // The client edited a task it read from a stripped list response, so any
    // attachment it did not re-upload arrives without its bytes. Put them back
    // from `before` or the save would wipe the image.
    // A task editor moving a parent moves its sub-tasks too (lib/task-cascade.js). The
    // assignee-only status path does not: that caller may not own the sub-tasks.
    // A story handed to QA: stamp who handed it over and when (the QA board sorts by it).
    const parentAfterSave = 'parentId' in updates ? updates.parentId : before.parentId;
    const enteringReview = 'status' in updates && updates.status === QA_STATUS && before.status !== QA_STATUS && !parentAfterSave;
    // Not while anything under the story is still open — for everyone (lib/review-gate.js).
    if (enteringReview) {
      const blockers = reviewBlockers(QA_STATUS, { id: taskId, parentId: null }, await loadTasks(slug, v))
      if (blockers.length) return res.status(400).json({ error: subtasksOpenMessage(blockers) });
    }
    if (enteringReview) {
      updates.qa = { ...(before.qa || {}), state: 'review', devPass: null, submittedBy: getAuditUser(req)?.name || null, submittedAt: new Date().toISOString() };
    }
    const cascaded = [];
    let task;
    try {
      task = await updateTask(slug, v, taskId, updates, { cascade: canEditTask, cascaded });
    } catch (e) {
      if (e && e.code === 'TASK_ID') return res.status(409).json({ error: e.message });
      if (e && (e.code === 'TASK_POINTS' || e.code === 'TASK_STATUS')) return res.status(400).json({ error: e.message });
      throw e;
    }
    const details = { slug, version: v, taskId, fields: Object.keys(updates) };
    if ('status' in updates) { details.statusFrom = before.status; details.statusTo = updates.status; }
    if (cascaded.length) details.cascadedTaskIds = cascaded.map(c => c.id);
    await logAudit(req, 'update_task', 'task', details);
    await recordTaskUpdate(slug, v, taskId, getAuditUser(req), before, updates);
    await Promise.all(cascaded.map(c => recordTaskUpdate(slug, v, c.id, getAuditUser(req), c.before, { status: updates.status })));
    await notifyTaskChange(getAuditUser(req)?.name, { slug, version: v, before, updates });
    if (enteringReview) await notifyQaReviewers(slug, task, getAuditUser(req)?.name || null);
    return res.status(200).json(stripTaskMedia(task, slug, v));
  }
  if (req.method === 'DELETE') {
    // Deletion is superadmin-only. Subadmins can create/edit/assign but never delete.
    if (!requireSuperAdmin(req, res)) return;
    const count = await deleteTask(slug, v, taskId);
    await logAudit(req, 'delete_task', 'task', { slug, version: v, taskId, deletedCount: count });
    return res.status(200).json({ deleted: count });
  }
  if (req.method === 'PATCH') {
    if (!await requirePermission('task:update', slug)(req, res)) return;
    const { direction, action, targetId, position, status, orderedIds, positions } = req.body || {};
    if (action === 'boardReorder') {
      const tasks = await reorderBoard(slug, v, status, Array.isArray(orderedIds) ? orderedIds : []);
      await logAudit(req, 'board_reorder', 'task', { slug, version: v, status, count: (orderedIds || []).length });
      return res.status(200).json(stripTasksMedia(tasks, slug, v));
    }
    if (action === 'restorePositions') {
      // The undo payload is a whole-tree snapshot, so most entries re-state the
      // parent a task already has; only the ones that actually change it are gated.
      if (!await allowReparent(req, res, slug, v, Array.isArray(positions) ? positions : [])) return;
      const tasks = await restorePositions(slug, v, Array.isArray(positions) ? positions : []);
      await logAudit(req, 'restore_positions', 'task', { slug, version: v, count: (positions || []).length });
      return res.status(200).json(stripTasksMedia(tasks, slug, v));
    }
    if (action === 'move') {
      // A drag names a target and a position, not a parent. Resolve the parent the
      // move will produce before deciding whether an admin may make it.
      if (await isNestingCapped(req, slug)) {
        const parentId = moveParentId(await listTasks(slug, v), targetId, position);
        if (parentId !== undefined && !await allowReparent(req, res, slug, v, [{ id: taskId, parentId }])) return;
      }
      {
        // A started sub-task dragged up to story level needs points like any story.
        const list = await listTasks(slug, v);
        const moving = list.find(t => t.id === taskId);
        const parentId = moveParentId(list, targetId, position);
        if (moving && moving.parentId && parentId === null && needsPoints(moving.status, { parentId: null, points: moving.points })) {
          return res.status(400).json({ error: POINTS_NEEDED });
        }
        // … and a started story dragged under another needs hours like any sub-task.
        if (moving && !moving.parentId && parentId && needsHours(moving.status, { parentId, hours: moving.hours })) {
          return res.status(400).json({ error: HOURS_NEEDED });
        }
      }
      const tasks = await moveTask(slug, v, taskId, targetId, position);
      if (!tasks) return res.status(404).json({ error: 'Not found' });
      await logAudit(req, 'move_task', 'task', { slug, version: v, taskId, targetId, position });
      return res.status(200).json(stripTasksMedia(tasks, slug, v));
    }
    const tasks = await reorderTask(slug, v, taskId, direction);
    if (!tasks) return res.status(404).json({ error: 'Not found' });
    await logAudit(req, 'reorder_task', 'task', { slug, version: v, taskId, direction });
    return res.status(200).json(stripTasksMedia(tasks, slug, v));
  }
  res.status(405).json({ error: 'Method not allowed' });
}
