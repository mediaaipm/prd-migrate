const { Redis } = require('@upstash/redis');
let _kv;
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN }); return _kv; }

const { slugify } = require('./slugify');
const { TEAMS } = require('./task-teams');

// Task id prefix shown before the per-project sequence (e.g. ENG -> ENG-1).
// Uppercase alphanumeric, max 8 chars. Empty string clears it.
function normalizeTaskPrefix(prefix) {
  if (prefix == null) return '';
  return String(prefix).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

// Starting number for a project's task ids (e.g. start at ENG-1001). Positive
// integer; anything invalid falls back to 1.
function normalizeTaskSeqStart(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function bumpVersion(version, type) {
  const parts = version.split('.').map(Number);
  while (parts.length < 3) parts.push(0);
  const [major, minor, patch] = parts;
  if (type === 'major') return `${major + 1}.0.0`;
  if (type === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function sortVersionsDesc(versions) {
  return versions.sort((a, b) => {
    const av = a.version.split('.').map(Number);
    const bv = b.version.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((bv[i] || 0) !== (av[i] || 0)) return (bv[i] || 0) - (av[i] || 0);
    }
    return 0;
  });
}

function latestFromVersionStrings(ids) {
  if (!ids || !ids.length) return null;
  return [...ids].sort((a, b) => {
    const av = a.split('.').map(Number);
    const bv = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((bv[i] || 0) !== (av[i] || 0)) return (bv[i] || 0) - (av[i] || 0);
    }
    return 0;
  })[0];
}

// Recomputes and saves latestVersion + pendingProposals onto the project meta.
// Call after any version or proposal mutation.
async function refreshProjectStats(slug) {
  const meta = await getKv().get(`project:${slug}`);
  if (!meta) return;

  const [versionIds, proposalIds] = await Promise.all([
    getKv().smembers(`versions:${slug}`),
    getKv().smembers(`proposals:${slug}`),
  ]);

  const latestVersion = latestFromVersionStrings(versionIds);

  let pendingProposals = 0;
  if (proposalIds && proposalIds.length) {
    const proposals = await getKv().mget(...proposalIds.map(id => `proposal:${slug}:${id}`));
    pendingProposals = proposals.filter(p => p && p.status === 'pending').length;
  }

  await getKv().set(`project:${slug}`, { ...meta, latestVersion, pendingProposals });
}

// --- Projects ---

async function listProjects() {
  const slugs = await getKv().smembers('projects');
  if (!slugs || !slugs.length) return [];
  // Single mget for all project metas — stats are denormalized onto the meta
  const metas = await getKv().mget(...slugs.map(s => `project:${s}`));
  return metas
    .map((meta, i) => meta ? { ...meta, slug: slugs[i] } : null)
    .filter(Boolean);
}

// The project record alone — no versions (full markdown each) or proposals. For callers
// that only need name / prefix / taskAcl.
async function getProjectMeta(slug) {
  const meta = await getKv().get(`project:${slug}`);
  return meta ? { ...meta, slug } : null;
}

async function getProject(slug) {
  const meta = await getKv().get(`project:${slug}`);
  if (!meta) return null;
  const [versions, proposals] = await Promise.all([listVersions(slug), listProposals(slug)]);
  return { ...meta, slug, versions, proposals };
}

async function createProject(name, description, { status, priority, members, taskPrefix, taskSeqStart } = {}) {
  const slug = slugify(name);
  const initVersion = '1.0.0';
  const meta = {
    id: slug, name, description: description || '',
    status: status || 'active',
    priority: priority || 'medium',
    members: Array.isArray(members) ? members : [],
    taskPrefix: normalizeTaskPrefix(taskPrefix),
    taskSeqStart: normalizeTaskSeqStart(taskSeqStart),
    createdAt: new Date().toISOString(),
    latestVersion: initVersion,
    pendingProposals: 0,
  };
  const versionData = {
    version: initVersion,
    createdAt: new Date().toISOString(),
    content: `# ${name}\n\n## Overview\n\n${description || ''}\n\n## Features\n\n- \n\n## Requirements\n\n- \n`,
  };
  await Promise.all([
    getKv().set(`project:${slug}`, meta),
    getKv().sadd('projects', slug),
    getKv().set(`version:${slug}:${initVersion}`, versionData),
    getKv().sadd(`versions:${slug}`, initVersion),
  ]);
  return { ...meta, slug };
}

function normalizeTaskAcl(acl) {
  if (!acl || typeof acl !== 'object') return null;
  const out = {};
  if (typeof acl.assigneeCanChangeStatus === 'boolean') out.assigneeCanChangeStatus = acl.assigneeCanChangeStatus;
  if (Array.isArray(acl.assigneeStatuses)) out.assigneeStatuses = acl.assigneeStatuses.filter(s => typeof s === 'string');
  else if (acl.assigneeStatuses === null) out.assigneeStatuses = null;
  return Object.keys(out).length ? out : null;
}

async function updateProject(slug, { name, description, status, priority, members, taskAcl, taskPrefix, taskSeqStart }) {
  const meta = await getKv().get(`project:${slug}`);
  if (!meta) return null;
  const updated = {
    ...meta,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(members !== undefined ? { members: Array.isArray(members) ? members : [] } : {}),
    ...(taskAcl !== undefined ? { taskAcl: normalizeTaskAcl(taskAcl) } : {}),
    ...(taskPrefix !== undefined ? { taskPrefix: normalizeTaskPrefix(taskPrefix) } : {}),
    ...(taskSeqStart !== undefined ? { taskSeqStart: normalizeTaskSeqStart(taskSeqStart) } : {}),
    updatedAt: new Date().toISOString(),
  };
  await getKv().set(`project:${slug}`, updated);
  return { ...updated, slug };
}

async function deleteProject(slug) {
  const meta = await getKv().get(`project:${slug}`);
  if (!meta) return false;

  const [proposalIds, versionIds, epicIds] = await Promise.all([
    getKv().smembers(`proposals:${slug}`),
    getKv().smembers(`versions:${slug}`),
    getKv().smembers(`epics:${slug}`),
  ]);
  // Task lists in either format (lib/task-store.js) — a re-created project with the
  // same slug must not inherit them.
  const { listStorageKeys } = require('./task-store');
  const listKeys = [...(versionIds || []).map(v => `tasks:${slug}:${v}`), `tasks:${slug}:__root`];
  await getKv().del(...listKeys.flatMap(listStorageKeys));
  await Promise.all([
    ...(proposalIds || []).map(id => getKv().del(`proposal:${slug}:${id}`)),
    ...(versionIds || []).map(v => getKv().del(`version:${slug}:${v}`)),
    ...(epicIds || []).map(id => getKv().del(`epic:${slug}:${id}`)),
    getKv().del(`epics:${slug}`),
    getKv().del(`proposals:${slug}`),
    getKv().del(`versions:${slug}`),
    getKv().del(`labels:${slug}`),
    getKv().del(`columns:${slug}`),
    getKv().del(`categories:${slug}`),
    // Required here, not at the top: sprint-store pulls in task-store, and the project
    // store should not load the task layer just to delete a project.
    require('./sprint-store').deleteAllSprints(slug),
    getKv().del(`project:${slug}`),
    getKv().srem('projects', slug),
  ]);
  return true;
}

// --- Versions ---

async function listVersions(slug) {
  const versionIds = await getKv().smembers(`versions:${slug}`);
  if (!versionIds || !versionIds.length) return [];
  const items = await getKv().mget(...versionIds.map(v => `version:${slug}:${v}`));
  return sortVersionsDesc(items.filter(Boolean));
}

// Version names only, newest first — no markdown. For callers that list versions
// (the Tasks version picker, MCP get_project) without showing their content.
async function listVersionNames(slug) {
  const ids = (await getKv().smembers(`versions:${slug}`)) || [];
  return sortVersionsDesc(ids.map(v => ({ version: String(v) })));
}

async function getVersion(slug, version) {
  return getKv().get(`version:${slug}:${version}`);
}

async function saveVersion(slug, version, content) {
  const existing = await getKv().get(`version:${slug}:${version}`);
  if (!existing) return false;
  await getKv().set(`version:${slug}:${version}`, { ...existing, content, updatedAt: new Date().toISOString() });
  return true;
}

async function createVersion(slug, bumpType, content) {
  const versionIds = await getKv().smembers(`versions:${slug}`);
  const latest = latestFromVersionStrings(versionIds || []) || '1.0.0';
  const newVer = bumpType === 'same' ? latest : bumpVersion(latest, bumpType);
  const data = { version: newVer, createdAt: new Date().toISOString(), content: content || '' };
  await Promise.all([
    getKv().set(`version:${slug}:${newVer}`, data),
    getKv().sadd(`versions:${slug}`, newVer),
  ]);
  await refreshProjectStats(slug);
  return data;
}

async function deleteVersion(slug, version) {
  const removed = await getKv().srem(`versions:${slug}`, version);
  if (!removed) return false;
  // Attachment bytes sit in their own keys, so dropping the task list would strand
  // them. Read the list before deleting it.
  const { deleteTasksMedia } = require('./task-media');
  const { readTaskLists, listStorageKeys, withTaskLock } = require('./task-store');
  const listKey = `tasks:${slug}:${version}`;
  // Under the list's lock (no save can land mid-delete), every key of the list in
  // either format (lib/task-store.js) in one DEL.
  const doomed = await withTaskLock(slug, version, async () => {
    const [list] = await readTaskLists([listKey]);
    await getKv().del(`version:${slug}:${version}`, ...listStorageKeys(listKey));
    return list;
  });
  await deleteTasksMedia(slug, version, Array.isArray(doomed) ? doomed : []);
  await refreshProjectStats(slug); // recomputes latestVersion from remaining versions
  return true;
}

// --- Proposals ---

async function listProposals(slug) {
  const ids = await getKv().smembers(`proposals:${slug}`);
  if (!ids || !ids.length) return [];
  const items = await getKv().mget(...ids.map(id => `proposal:${slug}:${id}`));
  return items.filter(Boolean).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function getProposal(slug, id) {
  return getKv().get(`proposal:${slug}:${id}`);
}

async function createProposal(slug, title, description, content, assignee, startDate, dueDate) {
  const id = `prop-${Date.now()}`;
  const proposal = {
    id, title,
    description: description || '',
    content: content || '',
    assignee: assignee || '',
    startDate: startDate || null,
    dueDate: dueDate || null,
    status: 'pending',
    createdAt: new Date().toISOString(),
    promotedToVersion: null,
  };
  await Promise.all([
    getKv().set(`proposal:${slug}:${id}`, proposal),
    getKv().sadd(`proposals:${slug}`, id),
  ]);
  await refreshProjectStats(slug);
  return proposal;
}

async function deleteProposal(slug, id) {
  const removed = await getKv().srem(`proposals:${slug}`, id);
  if (!removed) return false;
  await getKv().del(`proposal:${slug}:${id}`);
  await refreshProjectStats(slug);
  return true;
}

async function updateProposal(slug, id, updates) {
  const existing = await getKv().get(`proposal:${slug}:${id}`);
  if (!existing) return null;
  const updated = { ...existing, ...updates, updatedAt: new Date().toISOString() };
  await getKv().set(`proposal:${slug}:${id}`, updated);
  if ('status' in updates) await refreshProjectStats(slug);
  return updated;
}

async function promoteProposal(slug, id, bumpType) {
  const proposal = await getProposal(slug, id);
  if (!proposal) return null;
  // createVersion already calls refreshProjectStats; updateProposal will too
  const newVersion = await createVersion(slug, bumpType, proposal.content);
  await updateProposal(slug, id, { status: 'promoted', promotedToVersion: newVersion.version });
  return newVersion;
}

// --- Board columns (project-level, superadmin-owned) ---
// One layout per project, shared by every user and by every version-scoped board.
// Null means "never set" — the client falls back to DEFAULT_COLUMNS.

async function getBoardColumns(slug) {
  const cols = await getKv().get(`columns:${slug}`);
  return Array.isArray(cols) && cols.length ? cols : null;
}

function normalizeColumns(columns) {
  if (!Array.isArray(columns) || !columns.length) return null;
  const seen = new Set();
  const out = [];
  for (const c of columns) {
    const status = typeof c?.status === 'string' ? c.status.trim() : '';
    if (!status || seen.has(status)) continue;
    seen.add(status);
    out.push({
      status,
      label: (typeof c.label === 'string' && c.label.trim()) || status,
      color: typeof c.color === 'string' ? c.color : '#94a3b8',
    });
  }
  return out.length ? out : null;
}

async function setBoardColumns(slug, columns) {
  const normalized = normalizeColumns(columns);
  if (!normalized) return null;
  await getKv().set(`columns:${slug}`, normalized);
  return normalized;
}

// --- Task categories (project-level, superadmin-owned) ---
// The middle axis of the board: story lane › category rail › status column.
// A category is a *field* on a task (`task.category` holds an id), never a task
// itself — so "Backend" is one thing per project rather than one throwaway parent
// task under every story.
//
// `id` is an immutable slug, `name` is the renameable display text — the same
// split as a column's `status`/`label`, so a rename never touches a task.
// Null means "never configured"; an empty array means "configured, then emptied",
// and both are legitimate. The client renders no rails in either case.

async function getTaskCategories(slug) {
  const cats = await getKv().get(`categories:${slug}`);
  return Array.isArray(cats) ? cats : null;
}

function normalizeCategories(categories) {
  if (!Array.isArray(categories)) return null;
  const seen = new Set();
  const out = [];
  for (const c of categories) {
    const id = typeof c?.id === 'string' ? c.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: (typeof c.name === 'string' && c.name.trim()) || id,
      color: typeof c.color === 'string' ? c.color : '#94a3b8',
    });
  }
  return out;
}

// Unlike setBoardColumns, an empty list is a valid save — deleting the last
// category is allowed, and leaves the project with no rails.
async function setTaskCategories(slug, categories) {
  const normalized = normalizeCategories(categories);
  if (!normalized) return null;
  await getKv().set(`categories:${slug}`, normalized);
  return normalized;
}

// --- Labels (project-level, Trello-style colored tags) ---

// Teams (what tasks' `labelIds` hold) are fixed for every project — lib/task-teams.js.
// The old per-project `labels:{slug}` list is only read by the one-off conversion.
async function listLabels() {
  return TEAMS;
}

module.exports = {
  getProjectMeta,
  listVersionNames,
  listProjects, getProject, createProject, updateProject, deleteProject,
  listVersions, getVersion, saveVersion, createVersion, deleteVersion,
  listProposals, getProposal, createProposal, updateProposal, promoteProposal, deleteProposal,
  listLabels,
  getBoardColumns, setBoardColumns,
  getTaskCategories, setTaskCategories,
};
