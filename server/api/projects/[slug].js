const { getProject, getProjectMeta, listVersionNames, updateProject, deleteProject } = require('../../../lib/prd-store');
const { logAudit } = require('../../../lib/audit-log');
const { requirePermission, requireProjectAccess, hasPermission } = require('../../../lib/require-permission');
const { requireSuperAdmin } = require('../../../lib/require-superadmin');
const { foldRootList } = require('../../../lib/task-move-version');
const { migrateTaskTeams } = require('../../../lib/team-migrate');
const { migrateSubtaskReview } = require('../../../lib/subtask-review-migrate');
const { migratePointsCap } = require('../../../lib/points-cap-migrate');

// slug → when the housekeeping below last completed on this instance.
const checkedAt = new Map();
const FRESH_MS = 10 * 60 * 1000;
function recentlyChecked(slug) {
  const t = checkedAt.get(slug);
  return t != null && Date.now() - t < FRESH_MS;
}

export default async function handler(req, res) {
  const { slug } = req.query;
  if (!await requireProjectAccess(slug, req, res)) return;
  if (req.method === 'GET') {
    // Housekeeping, at most once per FRESH_MS per warm instance: each step is a Redis
    // round trip (or several) even when there is nothing to do, and they used to run
    // on every project GET, one after another — the bulk of this route's time when the
    // database is far from the function. A failed step is retried on the next request.
    if (!recentlyChecked(slug)) {
      let ok = true;
      const step = async (name, fn) => { try { await fn(slug); } catch (e) { ok = false; console.error(name, slug, e && e.message); } };
      // Leftover unversioned tasks join the latest version (lib/task-move-version.js).
      await step('foldRootList', foldRootList);
      // One-off: old per-project labels → the fixed teams (lib/team-migrate.js).
      await step('migrateTaskTeams', migrateTaskTeams);
      // One-off: sub-tasks left in In review → Done (lib/subtask-review-migrate.js).
      await step('migrateSubtaskReview', migrateSubtaskReview);
      // One-off: estimates above 13 → 13 (lib/points-cap-migrate.js).
      await step('migratePointsCap', migratePointsCap);
      if (ok) checkedAt.set(slug, Date.now());
    }
    // ?slim=1 — the project record plus version *names*: no PRD markdown, no proposals.
    // What every page needs that only shows the name / prefix / version picker
    // (Tasks, Backlog, Sprints, Epics, QA) and MCP get_project. The full record loads
    // every version's whole PRD text — only the PRD and Diff pages read that.
    if (req.query.slim) {
      const meta = await getProjectMeta(slug);
      if (!meta) return res.status(404).json({ error: 'Project not found' });
      const canVersions = await hasPermission(req, 'version:view', slug);
      return res.status(200).json({ ...meta, versions: canVersions ? await listVersionNames(slug) : [], proposals: [] });
    }
    const project = await getProject(slug);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // Reads are not audited: this route backs nearly every project page, and logging
    // each load pushed real changes out of the capped audit log.
    // The project record embeds its versions and proposals, so the visibility
    // permissions have to be applied here too — not just on the list routes.
    const [canVersions, canProposals] = await Promise.all([
      hasPermission(req, 'version:view', slug),
      hasPermission(req, 'proposal:view', slug),
    ]);
    return res.status(200).json({
      ...project,
      versions: canVersions ? (project.versions || []) : [],
      proposals: canProposals ? (project.proposals || []) : [],
    });
  }
  if (req.method === 'PUT') {
    if (!await requirePermission('project:update', slug)(req, res)) return;
    const { description, status, priority, members, taskAcl, taskPrefix, taskSeqStart } = req.body || {};
    // A rename may change the display name but never blank it. The slug is untouched.
    let { name } = req.body || {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Project name cannot be empty.' });
      name = name.trim().slice(0, 120);
    }
    const project = await updateProject(slug, { name, description, status, priority, members, taskAcl, taskPrefix, taskSeqStart });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    await logAudit(req, 'update_project', 'project', { slug, name });
    return res.status(200).json(project);
  }
  if (req.method === 'DELETE') {
    if (!requireSuperAdmin(req, res)) return;
    const ok = await deleteProject(slug);
    if (!ok) return res.status(404).json({ error: 'Project not found' });
    await logAudit(req, 'delete_project', 'project', { slug });
    return res.status(200).json({ deleted: true });
  }
  res.status(405).json({ error: 'Method not allowed' });
}
