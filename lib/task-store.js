const { AsyncLocalStorage } = require('async_hooks');
const { epicIdsOf, requestedEpicIds } = require('./epic-ids');
const { cascadeStatus } = require('./task-cascade');
const { isFibonacciPoints, snapToFibonacci, FIBONACCI_POINTS } = require('./story-points');
const { isSubtaskStatus, subtaskStatus, SUBTASK_STATUSES } = require('./subtask-status');
const { Redis } = require('@upstash/redis');
const { offloadTasksMedia, deleteTasksMedia } = require('./task-media');
const { sanitizeAcceptance } = require('./task-acceptance');
const { sanitizeUserStory } = require('./user-story');
const { teamIdsOf } = require('./task-teams');
let _kv;
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv; }

function tasksKey(slug, version) {
  return version ? `tasks:${slug}:${version}` : `tasks:${slug}:__root`;
}

// --- Read cache (bandwidth) ---
// Upstash bills bandwidth, and a task list is one big value that almost every page
// reads whole (My tasks / Teams / people / Insights read every list of every project).
// Each list has a tiny revision key `tasksrev:{listKey}` that saveTasks() replaces with
// a fresh random token on every write; a warm server instance keeps the parsed list
// next to the revision it was read at, so a read costs one small GET of the revision
// unless the list changed. Random tokens (not a counter) so a deleted and re-created
// list can never match an old cached entry. Entries also expire after CACHE_MAX_AGE_MS
// as a backstop against a write that skipped saveTasks().
const revKey = listKey => `tasksrev:${listKey}`;
const CACHE_MAX_AGE_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 96 * 1024 * 1024;
const listCache = new Map(); // listKey → { rev, data, bytes, at }
let cacheBytes = 0;
function newRev() { return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`; }
function cacheDrop(key) {
  const e = listCache.get(key);
  if (e) { cacheBytes -= e.bytes; listCache.delete(key); }
}
function cachePut(key, rev, data) {
  cacheDrop(key);
  const bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes > CACHE_MAX_BYTES / 4) return;
  while (cacheBytes + bytes > CACHE_MAX_BYTES && listCache.size) cacheDrop(listCache.keys().next().value);
  listCache.set(key, { kind: 'str', rev, data, bytes, at: Date.now() });
  cacheBytes += bytes;
}

// --- Hash storage: one field per task (bandwidth) ---
// A list stored the old way is one JSON string, so every save uploads the whole list
// and every other server instance downloads it again. A converted list lives in:
//   tasksh:{s}    hash   task id → task JSON
//   tasksids:{s}  string JSON array of ids — the list's order (a hash has none)
//   tasksseq:{s}  string save counter; present = this list is converted
//   taskschg:{s}  zset   task id (or "~ids") → the counter value of its last change
//   tasksfrom:{s} string the old list's tasksrev at conversion (diagnostics)
// where {s} is the list key minus "tasks:". A save writes only the tasks that changed
// (diffed against the copy loaded under the lock); a warm reader asks for the ids
// changed since the counter it holds and fetches just those. The counter starts at
// Date.now() so a deleted and re-created list never goes backwards. The old string
// key is left alone as a backup until cleanup. Lists are converted by
// lib/task-storage-admin.js (Admin → Task storage); a brand-new list starts converted.
const hsuf = listKey => listKey.slice('tasks:'.length);
const hKey = k => `tasksh:${hsuf(k)}`;
const idsKey = k => `tasksids:${hsuf(k)}`;
const seqKey = k => `tasksseq:${hsuf(k)}`;
const chgKey = k => `taskschg:${hsuf(k)}`;
const fromKey = k => `tasksfrom:${hsuf(k)}`;
const IDS_MARK = '~ids';

let _raw;
// Values come back as stored strings (no JSON auto-parsing): the diff compares them.
function rawKv() { if (!_raw) _raw = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, automaticDeserialization: false, enableAutoPipelining: true }); return _raw; }

// Lua: one redis.call per field and HMGET in chunks — unpack() has a stack limit.
const H_FULL = `
local s = redis.call("get", KEYS[1])
if not s then return false end
return {s, redis.call("get", KEYS[2]) or "[]", redis.call("hgetall", KEYS[3])}`;

const H_DELTA = `
local s = redis.call("get", KEYS[1])
if not s then return false end
if tonumber(s) <= tonumber(ARGV[1]) then return {s} end
local ch = redis.call("zrangebyscore", KEYS[2], "(" .. ARGV[1], "+inf")
local want, ids = {}, false
for _, m in ipairs(ch) do if m == "${IDS_MARK}" then ids = true else want[#want + 1] = m end end
local vals = {}
local i = 1
while i <= #want do
  local part = {}
  for j = i, math.min(i + 499, #want) do part[#part + 1] = want[j] end
  local got = redis.call("hmget", KEYS[3], unpack(part))
  for j = 1, #part do local v = got[j]; if type(v) == "string" then vals[#vals + 1] = v else vals[#vals + 1] = "" end end
  i = i + 500
end
local idsJson = ""
if ids then idsJson = redis.call("get", KEYS[4]) or "[]" end
return {s, want, vals, idsJson}`;

// ARGV: token ("" = unlocked), base counter ("none" = new list), ids JSON ("" = order
// unchanged), #set, #del, initial counter, then id/json pairs, then deleted ids.
// -1 = lock lost, -2 = list moved under us (both replayed by the client as a 503).
const H_WRITE = `
if ARGV[1] ~= "" and redis.call("get", KEYS[1]) ~= ARGV[1] then return -1 end
local cur = redis.call("get", KEYS[2])
if ARGV[2] == "none" then
  if cur then return -2 end
elseif cur ~= ARGV[2] then return -2 end
local nset, ndel = tonumber(ARGV[4]), tonumber(ARGV[5])
local seq
if cur then seq = redis.call("incr", KEYS[2]) else redis.call("set", KEYS[2], ARGV[6]); seq = tonumber(ARGV[6]) end
local i = 7
for k = 1, nset do redis.call("hset", KEYS[4], ARGV[i], ARGV[i + 1]); redis.call("zadd", KEYS[3], seq, ARGV[i]); i = i + 2 end
for k = 1, ndel do redis.call("hdel", KEYS[4], ARGV[i]); redis.call("zadd", KEYS[3], seq, ARGV[i]); i = i + 1 end
if ARGV[3] ~= "" then redis.call("set", KEYS[5], ARGV[3]); redis.call("zadd", KEYS[3], seq, "${IDS_MARK}") end
return seq`;

const NONE = { kind: 'hash', seq: 'none', ids: [], json: new Map(), bytes: 0 };

function entryFrom(seq, ids, json) {
  let bytes = 0;
  for (const v of json.values()) bytes += v.length;
  return { kind: 'hash', seq: String(seq), ids, json, bytes, at: Date.now() };
}
function cacheEntry(key, e) {
  cacheDrop(key);
  if (e.bytes > CACHE_MAX_BYTES / 4) return;
  while (cacheBytes + e.bytes > CACHE_MAX_BYTES && listCache.size) cacheDrop(listCache.keys().next().value);
  listCache.set(key, e);
  cacheBytes += e.bytes;
}

async function hashFull(key) {
  const r = await rawKv().eval(H_FULL, [seqKey(key), idsKey(key), hKey(key)], []);
  if (!r) return null; // converted back meanwhile
  const [seq, idsJson, flat] = r;
  const json = new Map();
  for (let i = 0; i < flat.length; i += 2) json.set(flat[i], flat[i + 1]);
  const e = entryFrom(seq, JSON.parse(idsJson), json);
  if (e.ids.some(id => !json.has(id))) throw new Error(`Task list ${key} is inconsistent (an id without its task).`);
  cacheEntry(key, e);
  return e;
}

// The converted list at counter `seq` (or the current one when not given), synced
// through the cache: a hit costs nothing, a newer counter costs only the changed tasks.
// null = the list is not (or no longer) converted.
async function hashEntry(key, seq) {
  if (seq === undefined) {
    const s = await rawKv().get(seqKey(key));
    if (s == null) return null;
    seq = String(s);
  }
  const e = listCache.get(key);
  if (e && e.kind === 'hash') {
    if (e.seq === seq) { listCache.delete(key); listCache.set(key, e); return e; }
    if (Number(seq) > Number(e.seq)) {
      const r = await rawKv().eval(H_DELTA, [seqKey(key), chgKey(key), hKey(key), idsKey(key)], [e.seq]);
      if (!r) { cacheDrop(key); return null; }
      if (r.length === 1) return hashFull(key); // counter went backwards: list re-created
      const [s2, want, vals, idsJson] = r;
      const cur = listCache.get(key);
      if (cur !== e) return cur && cur.kind === 'hash' && Number(cur.seq) >= Number(s2) ? cur : hashFull(key);
      for (let i = 0; i < want.length; i++) {
        if (vals[i]) e.json.set(want[i], vals[i]); else e.json.delete(want[i]);
      }
      if (idsJson) {
        e.ids = JSON.parse(idsJson);
        const keep = new Set(e.ids);
        for (const id of [...e.json.keys()]) if (!keep.has(id)) e.json.delete(id);
      }
      if (e.ids.some(id => !e.json.has(id))) return hashFull(key);
      const fresh = entryFrom(s2, e.ids, e.json);
      cacheEntry(key, fresh);
      return fresh;
    }
  }
  return hashFull(key);
}

const materialize = e => e.ids.map(id => JSON.parse(e.json.get(id)));

// Reads several task lists (null for a missing key), through the cache. Callers get
// their own copies — mutators edit the arrays they load.
async function readTaskLists(keys) {
  if (!keys.length) return [];
  const marks = await rawKv().mget(...keys.map(seqKey), ...keys.map(revKey));
  const out = new Array(keys.length).fill(null);
  const legacy = keys.map((_, i) => i).filter(i => marks[i] == null);
  await Promise.all(keys.map(async (k, i) => {
    if (marks[i] == null) return;
    const e = await hashEntry(k, String(marks[i]));
    const lock = heldLocks.getStore()?.get(k);
    if (e && lock) lock.loadedSeq = e.seq; // the base saveHashList diffs against
    if (e) out[i] = materialize(e);
    else { const [d] = await readTaskLists([k]); out[i] = d; }
  }));
  if (legacy.length) {
    const sub = legacy.map(i => keys[i]);
    const got = await readLegacyLists(sub, legacy.map(i => marks[keys.length + i]));
    legacy.forEach((i, j) => { out[i] = got[j]; });
  }
  return out;
}

// Old-format lists (one JSON string), cached against tasksrev.
async function readLegacyLists(keys, revs) {
  const kv = getKv();
  const out = new Array(keys.length).fill(null);
  const miss = [];
  keys.forEach((k, i) => {
    const e = listCache.get(k);
    if (e && e.kind === 'str' && revs[i] != null && e.rev === String(revs[i]) && Date.now() - e.at < CACHE_MAX_AGE_MS) {
      listCache.delete(k); listCache.set(k, e); // LRU touch
      out[i] = structuredClone(e.data);
    } else miss.push(i);
  });
  if (miss.length) {
    const lists = await kv.mget(...miss.map(i => keys[i]));
    await Promise.all(miss.map(async (i, j) => {
      const data = lists[j] ?? null;
      out[i] = data;
      let rev = revs[i] != null ? String(revs[i]) : null;
      if (rev == null && data != null) {
        // First read since this cache existed: stamp a revision, but only cache when
        // our stamp won (a concurrent save's token means the list may be newer).
        const mine = newRev();
        try { if (await kv.set(revKey(keys[i]), mine, { nx: true })) rev = mine; } catch {}
      }
      if (rev != null && data != null) cachePut(keys[i], rev, structuredClone(data));
      else cacheDrop(keys[i]);
    }));
  }
  return out;
}

// Thrown when an admin-supplied task id (`seq`) is invalid or already taken.
// API handlers map this to a 409 instead of a 500.
class TaskPointsError extends Error {
  constructor(message) { super(message); this.code = 'TASK_POINTS'; }
}
class TaskStatusError extends Error {
  constructor(message) { super(message); this.code = 'TASK_STATUS'; }
}

// opts.ifStatus on updateTask: the task moved on since the caller looked (a QA
// verdict on a story somebody already dragged out of review). 409.
class TaskConflictError extends Error {
  constructor(message) { super(message); this.code = 'TASK_CONFLICT'; }
}

class TaskIdError extends Error {
  constructor(message) { super(message); this.code = 'TASK_ID'; }
}

// Thrown when the per-list write lock could not be taken in time. Handlers map this to
// a 503, which the client write queue treats as transient and replays.
class TaskLockError extends Error {
  constructor() { super('Another change to this project is still saving. Please retry.'); this.code = 'TASK_LOCK'; }
}

// A project's tasks are one redis value, and Upstash rejects any request over 10 MB.
// Before attachments were offloaded to their own keys, one project's list reached that
// ceiling and every task create after it failed with an unexplained 500. The list is
// metadata-only now, so this is a backstop, not a routine limit — but it fails loudly
// and early rather than as an opaque error out of the redis client.
const MAX_LIST_BYTES = 8 * 1024 * 1024;

class TaskListTooLargeError extends Error {
  constructor(bytes) {
    super(`This project's task list is too large to save (${(bytes / 1048576).toFixed(1)} MB). Remove some attachments or split the work across versions.`);
    this.code = 'TASK_LIST_SIZE';
    this.bytes = bytes;
  }
}

const LOCK_TTL_MS = 10000;   // longest a single load→save cycle may hold the lock
const LOCK_WAIT_MS = 8000;   // longest a request will queue behind another writer
const LOCK_RETRY_MS = 60;

const RELEASE_LOCK = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

// Fenced write: the list is only replaced while this request still owns the lock. The
// TTL is a safety net for a crashed holder, which means a slow holder (cold start, a
// slow media offload) can outlive it — another request then takes the lock, and a plain
// SET from the late holder would silently overwrite that request's save.
const FENCED_SET = 'if redis.call("get", KEYS[1]) == ARGV[1] then redis.call("set", KEYS[2], ARGV[2]) redis.call("set", KEYS[3], ARGV[3]) return 1 else return 0 end';

// The task-list locks held by the current async call chain: list key → { lockKey, token }.
// saveTasks reads it to fence its write without every mutator passing a token around.
const heldLocks = new AsyncLocalStorage();

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Serialises the load→mutate→save cycle for one task list.
//
// Every mutator here rewrites the WHOLE array, so two overlapping requests would
// otherwise both load the same snapshot and the second SET would silently drop the
// first one's task — a create that "saved" and is then nowhere to be found, even after
// a reload. The lock makes the cycle atomic across concurrent requests, tabs and users.
//
// Callers MUST do their load *inside* fn — a snapshot read before the lock is already
// stale.
async function withTaskLock(slug, version, fn) {
  const kv = getKv();
  const key = `lock:tasks:${slug}:${version || '__root'}`;
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  let held = false;
  while (!held) {
    held = (await kv.set(key, token, { nx: true, px: LOCK_TTL_MS })) != null;
    if (held) break;
    if (Date.now() >= deadline) throw new TaskLockError();
    await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS)); // jitter
  }

  try {
    const held = new Map(heldLocks.getStore() || []);
    held.set(tasksKey(slug, version), { lockKey: key, token });
    return await heldLocks.run(held, fn);
  } finally {
    // Compare-and-delete: a lock that expired mid-write now belongs to another request
    // and must not be released by us.
    try { await kv.eval(RELEASE_LOCK, [key], [token]); } catch {}
  }
}

// Every redis list that holds tasks for a project (root list + one per version).
async function taskListKeys(slug) {
  const versions = (await getKv().smembers(`versions:${slug}`)) || [];
  const keys = versions.map(v => `tasks:${slug}:${v}`);
  keys.push(tasksKey(slug, null));
  return keys;
}

// All display-id numbers currently in use across every version of the project.
// `excludeId` skips one task (used so editing a task doesn't collide with itself).
async function projectSeqs(slug, { excludeId } = {}) {
  const keys = await taskListKeys(slug);
  const lists = await readTaskLists(keys);
  const seqs = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (excludeId && t.id === excludeId) continue;
      const n = Number(t.seq);
      if (Number.isFinite(n)) seqs.push(n);
    }
  }
  return seqs;
}

// The project's configured starting id number (admin-set, default 1).
async function seqStart(slug) {
  const meta = await getKv().get(`project:${slug}`);
  const n = meta && Number(meta.taskSeqStart);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

// Next display-id number, allocated with a single atomic INCR. Ids are never reused.
//
// The old implementation recomputed the max by loading every task in every version on
// each create, which is what made task creation slow enough to be felt. The counter is
// now authoritative; the scan runs at most once per project, to seed it.
async function nextSeq(slug) {
  const kv = getKv();
  const key = `taskseq:${slug}`;
  const [n, start] = await Promise.all([kv.incr(key), seqStart(slug)]);

  // n === 1 means the counter did not exist. Either the project is new, or it predates
  // the counter and already has tasks — seed from the highest seq in use so we never
  // hand out a number twice.
  if (n === 1) {
    const seqs = await projectSeqs(slug);
    const floor = Math.max(start - 1, seqs.length ? Math.max(...seqs) : 0);
    if (floor >= 1) {
      const seeded = floor + 1;
      await kv.set(key, seeded);
      return seeded;
    }
    return Math.max(n, start);
  }

  // An admin raised the project's starting number after tasks already existed.
  if (n < start) {
    await kv.set(key, start);
    return start;
  }
  return n;
}

// Story points / estimate. Optional everywhere: an absent, blank, non-numeric or
// negative value is stored as null, which the analytics layer reads as "unestimated"
// and weighs as one. Rounded to one decimal and capped so a fat-fingered 99999999
// cannot dominate a burndown axis.
function normalizePoints(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(1000, Math.round(n * 10) / 10);
}

function computeNumbers(tasks) {
  const byId = {};
  const roots = [];
  tasks.forEach(t => { byId[t.id] = { ...t, _children: [] }; });
  tasks.forEach(t => {
    if (t.parentId && byId[t.parentId]) byId[t.parentId]._children.push(byId[t.id]);
    else roots.push(byId[t.id]);
  });

  function sortNodes(nodes) {
    nodes.sort((a, b) => a.order - b.order);
    nodes.forEach(n => sortNodes(n._children));
  }
  sortNodes(roots);

  function assign(nodes, prefix) {
    nodes.forEach((node, i) => {
      const auto = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
      node.number = node.numberOverride || auto;
      node.autoNumber = auto;
      assign(node._children, auto);
    });
  }
  assign(roots, '');

  return tasks.map(t => {
    const n = byId[t.id];
    return { ...t, number: n.number, autoNumber: n.autoNumber };
  });
}

async function loadTasks(slug, version) {
  const [data] = await readTaskLists([tasksKey(slug, version)]);
  return data || [];
}

// The single choke point for every task-list write. Offloading here (rather than in
// each mutator) means create, update, import, snapshot restore and the seq backfill
// all shed their attachment bytes without knowing they have to.
async function saveTasks(slug, version, tasks) {
  // Only a story carries epics (`epicIds`, lib/epic-ids.js). A story nested under
  // another task — by edit, drag, undo or import — stops being a story and follows its
  // new story's epics instead. The old single `epicId` is folded into the list here.
  for (const t of tasks) {
    if (!t) continue;
    if ('epicId' in t) { if (!Array.isArray(t.epicIds)) t.epicIds = epicIdsOf(t); delete t.epicId; }
    if (t.parentId && Array.isArray(t.epicIds) && t.epicIds.length) t.epicIds = [];
  }
  const prepared = await offloadTasksMedia(slug, version, tasks);
  const bytes = Buffer.byteLength(JSON.stringify(prepared));
  if (bytes > MAX_LIST_BYTES) throw new TaskListTooLargeError(bytes);
  const listKey = tasksKey(slug, version);
  const lock = heldLocks.getStore()?.get(listKey);
  if (await isHashList(listKey)) return saveHashList(listKey, prepared, lock);
  const rev = newRev();
  cacheDrop(listKey);
  if (!lock) {
    await getKv().set(listKey, prepared);
    await getKv().set(revKey(listKey), rev);
    return prepared;
  }
  const written = await getKv().eval(FENCED_SET, [lock.lockKey, listKey, revKey(listKey)], [lock.token, JSON.stringify(prepared), rev]);
  // Our lock expired mid-cycle and someone else may have saved since: refuse rather than
  // overwrite. TaskLockError is the 503 the client's submit queue already replays, and
  // the replay re-reads the list, so nothing is lost.
  if (Number(written) !== 1) throw new TaskLockError();
  cachePut(listKey, rev, structuredClone(prepared));
  return prepared;
}

// Converted list → hash. Not converted but present → the old string. Neither (a new
// list) → hash from the start: every production list is converted and the old copies
// are gone, so the rollback reason for starting new lists in the old format is moot,
// and an old-format list uploads the whole list on every edit.
async function isHashList(listKey) {
  const [seq, old] = await Promise.all([rawKv().exists(seqKey(listKey)), rawKv().exists(listKey)]);
  return Number(seq) === 1 || Number(old) === 0;
}

async function saveHashList(listKey, prepared, lock) {
  // The base must be the list as loaded under the lock (readTaskLists records that
  // counter on the lock). The cache normally still holds exactly that; if the list moved
  // since (a write that skipped the lock), refuse rather than diff against a list this
  // caller never saw. H_WRITE re-checks the counter atomically.
  const base = (await hashEntry(listKey)) || NONE;
  if (lock && lock.loadedSeq && base.seq !== lock.loadedSeq) { cacheDrop(listKey); throw new TaskLockError(); }
  const ids = [];
  const json = new Map();
  const sets = [];
  for (const t of prepared) {
    if (!t || typeof t.id !== 'string' || !t.id) throw new Error('Cannot save a task without an id.');
    if (json.has(t.id)) throw new Error(`Cannot save: task id ${t.id} appears twice in ${listKey}.`);
    const j = JSON.stringify(t);
    json.set(t.id, j);
    ids.push(t.id);
    if (base.json.get(t.id) !== j) sets.push(t.id, j);
  }
  const dels = base.ids.filter(id => !json.has(id));
  const idsChanged = ids.length !== base.ids.length || ids.some((id, i) => id !== base.ids[i]);
  if (base.seq !== 'none' && !sets.length && !dels.length && !idsChanged) return prepared;
  const written = await rawKv().eval(
    H_WRITE,
    [lock ? lock.lockKey : 'lock:none', seqKey(listKey), chgKey(listKey), hKey(listKey), idsKey(listKey)],
    [lock ? lock.token : '', base.seq, idsChanged ? JSON.stringify(ids) : '', String(sets.length / 2), String(dels.length), String(Date.now()), ...sets, ...dels],
  );
  // Lock expired mid-cycle, or someone saved without the lock since we loaded: refuse
  // rather than overwrite. TaskLockError is the 503 the client replays.
  if (Number(written) < 0) { cacheDrop(listKey); throw new TaskLockError(); }
  cacheEntry(listKey, entryFrom(written, ids, json));
  if (lock) lock.loadedSeq = String(written);
  return prepared;
}

// How many tasks sit in each status, across every version of the project and
// including archived ones. The board is version-scoped and hides archived cards,
// so its own count is the wrong thing to gate a column delete on — a status can
// look empty in the view the super admin happens to be on and still hold work.
async function statusCounts(slug) {
  const keys = await taskListKeys(slug);
  const lists = await readTaskLists(keys);
  const counts = {};
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      const s = t && typeof t.status === 'string' ? t.status : '';
      if (!s) continue;
      counts[s] = (counts[s] || 0) + 1;
    }
  }
  return counts;
}

// Rewrite every task in `from` status to `to`, in every list of the project (every
// version, archived included) — how a column that still holds work is retired
// (PUT /columns with `moveTo`). Stories take `to` as is; sub-tasks snap onto their
// five statuses (subtaskStatus). Done stamps completedAt the way updateTask would.
// Each list is rewritten under its own lock. Returns how many tasks changed.
async function remapStatus(slug, from, to) {
  if (!from || !to || from === to) return 0;
  const versions = (await getKv().smembers(`versions:${slug}`)) || [];
  let changed = 0;
  for (const v of [null, ...versions]) {
    changed += await withTaskLock(slug, v, async () => {
      const tasks = await loadTasks(slug, v);
      let n = 0;
      const now = new Date().toISOString();
      const next = tasks.map(t => {
        if (!t || t.status !== from) return t;
        n++;
        const status = t.parentId ? subtaskStatus(to) : to;
        const out = { ...t, status, updatedAt: now };
        if (status === 'done' && !t.completedAt) out.completedAt = now;
        if (status !== 'done' && t.completedAt) out.completedAt = null;
        return out;
      });
      if (n) await saveTasks(slug, v, next);
      return n;
    });
  }
  return changed;
}

async function listTasks(slug, version) {
  const tasks = await loadTasks(slug, version);
  // Lazy backfill: any task created before seq existed gets one assigned now,
  // in creation order, so the prefixed id is stable from here on. This is a WRITE on a
  // read path, so it re-loads under the lock — otherwise a GET could save a snapshot
  // taken before a concurrent create and erase it.
  if (tasks.some(t => t.seq == null)) {
    return withTaskLock(slug, version, async () => {
      const fresh = await loadTasks(slug, version);
      const missing = fresh.filter(t => t.seq == null);
      if (!missing.length) return computeNumbers(fresh);
      missing.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
      for (const t of missing) t.seq = await nextSeq(slug);
      await saveTasks(slug, version, fresh);
      return computeNumbers(fresh);
    });
  }
  return computeNumbers(tasks);
}

// Tasks live in one list per version, plus the unversioned __root list. Sprints are
// project-wide, so a sprint's taskIds can point into any of those lists — hydrating
// one from __root alone silently drops every version-scoped task. Numbers stay
// computed per list, since they are positional within a version.
async function listTasksByVersion(slug) {
  const versions = (await getKv().smembers(`versions:${slug}`)) || [];
  const entries = [null, ...versions];
  const lists = await readTaskLists(entries.map(v => tasksKey(slug, v)));
  return entries.map((version, i) => ({
    version,
    tasks: computeNumbers(Array.isArray(lists[i]) ? lists[i] : []),
  }));
}

async function getTask(slug, version, taskId) {
  const tasks = await loadTasks(slug, version);
  return tasks.find(t => t.id === taskId) || null;
}

// Set on the task returned by createTask when the id already existed, i.e. the client
// retried a POST whose response it never saw. Symbols do not survive JSON.stringify,
// so this never reaches the wire — it only tells the route to skip the audit/history
// writes it already performed on the first attempt.
const REPLAYED = Symbol('replayed');

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

async function createTask(slug, version, data) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);

  // Clients generate the id so a queued create can be referenced by later queued
  // writes before it reaches redis, and so replaying it is a no-op instead of a
  // duplicate row. Must be checked before nextSeq(), which is not idempotent.
  const clientId = typeof data.id === 'string' && CLIENT_ID_RE.test(data.id) ? data.id : null;
  if (clientId) {
    const existing = tasks.find(t => t.id === clientId);
    if (existing) return Object.assign({ ...existing }, { [REPLAYED]: true });
  }

  const seq = await nextSeq(slug);
  const { title, description, status, priority, assignees, assignee, assignedBy, startDate, dueDate, parentId, numberOverride } = data;

  const siblings = tasks.filter(t => (t.parentId || null) === (parentId || null));
  const order = siblings.length > 0 ? Math.max(...siblings.map(t => t.order)) + 1 : 0;

  const normalizedAssignees = Array.isArray(assignees) ? assignees : (assignee ? [assignee] : []);

  const task = {
    id: clientId || `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    seq,
    title: title || 'Untitled',
    description: description || '',
    // A sub-task starts in one of its four states, whatever column it was added from.
    status: parentId ? subtaskStatus(status) : (status || 'todo'),
    priority: priority || 'medium',
    assignees: normalizedAssignees,
    assignedBy: assignedBy || null,
    startDate: startDate || null,
    dueDate: dueDate || null,
    parentId: parentId || null,
    order,
    boardOrder: order,
    numberOverride: numberOverride || null,
    // Id of a project category (`categories:{slug}`), or null to inherit whatever
    // the nearest ancestor carries. Never validated against the list here: a task
    // must survive its category being deleted, exactly as it survives its column.
    category: typeof data.category === 'string' && data.category.trim() ? data.category.trim() : null,
    // Only a story (root task) belongs to epics — a sub-task follows its story.
    // The route has already checked the epics exist; see epicLinkError in epic-store.
    epicIds: parentId ? [] : (requestedEpicIds(data) || []),
    labelIds: teamIdsOf(data.labelIds),
    attachments: Array.isArray(data.attachments) ? data.attachments : [],
    cover: data.cover || null,
    // New tasks land on the Fibonacci scale (imports and old clients included).
    points: snapToFibonacci(normalizePoints(data.points)),
    // Stamped server-side only — see updateTask. A task created straight into `done`
    // (import, duplicate, quick-add on the Done column) gets its timestamp here so the
    // burndown never has to guess.
    completedAt: (status || 'todo') === 'done' ? new Date().toISOString() : null,
    archived: false,
    updates: [],
    createdAt: new Date().toISOString(),
  };

  // Acceptance criteria ride along only when the create actually carried some.
  // A project's tasks are ONE redis value, so an empty array on every task is a
  // real cost for a field most tasks never use — same reason `checklist` is
  // absent until first written. See lib/task-acceptance.js.
  const acceptance = sanitizeAcceptance(data.acceptance);
  if (acceptance.length) task.acceptance = acceptance;
  // "As a… I want… so that…" — stories only, absent until written (lib/user-story.js).
  const userStory = parentId ? null : sanitizeUserStory(data.userStory);
  if (userStory) task.userStory = userStory;

  tasks.push(task);
  // Return the record as stored, not as posted: saveTasks moved the attachment bytes
  // out, and the caller echoes this straight back to the client.
  //
  // Numbered, too. A new task is appended after its last sibling, so it takes the next
  // number and renumbers nothing — which lets the client add the returned card to the
  // board as-is instead of re-fetching the whole list just to learn one number.
  const saved = await saveTasks(slug, version, tasks);
  const numbered = computeNumbers(saved);
  return numbered[numbered.length - 1];
  });
}

// opts.cascade: a status change carries the sub-tasks with it (lib/task-cascade.js),
// in the same locked write. The sub-tasks that changed are pushed onto
// opts.cascaded as { id, before } so the route can record their history.
async function updateTask(slug, version, taskId, updates, opts = {}) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const idx = tasks.findIndex(t => t.id === taskId);
  if (idx === -1) return null;

  const patch = { ...updates };
  // Admin override of the immutable display-id number. Must be a unique positive
  // integer across the whole project.
  if ('seq' in patch) {
    const n = Number(patch.seq);
    if (!Number.isInteger(n) || n < 1) throw new TaskIdError('Task ID number must be a positive whole number.');
    const taken = await projectSeqs(slug, { excludeId: taskId });
    if (taken.includes(n)) throw new TaskIdError(`Task ID number ${n} is already used in this project.`);
    patch.seq = n;
    // Keep the counter ahead so future auto-assigned ids never collide with this one.
    const counter = Number(await getKv().get(`taskseq:${slug}`)) || 0;
    if (n > counter) await getKv().set(`taskseq:${slug}`, n);
  }

  const before = tasks[idx];
  // Checked under the lock, so two verdicts on one story cannot both land.
  if (opts.ifStatus && before.status !== opts.ifStatus) {
    throw new TaskConflictError(`This story is no longer waiting here — it is now "${before.status}". Refresh and try again.`);
  }

  // A sub-task's status is one of four (lib/subtask-status.js). An old column status
  // echoed back unchanged by an edit form is kept; a new one must be one of the four.
  const parentAfter = 'parentId' in patch ? patch.parentId : before.parentId;
  if (parentAfter && 'status' in patch && patch.status !== before.status && !isSubtaskStatus(patch.status)) {
    throw new TaskStatusError(`A sub-task can only be ${SUBTASK_STATUSES.map(s => s.label).join(', ')}. Move its story to change columns.`);
  }

  if ('points' in patch) {
    patch.points = normalizePoints(patch.points);
    // A changed estimate must be on the Fibonacci scale; an old off-scale estimate
    // echoed back unchanged by the edit form is kept, never rewritten.
    if (patch.points != null && patch.points !== before.points && !isFibonacciPoints(patch.points)) {
      throw new TaskPointsError(`Story points must be one of ${FIBONACCI_POINTS.join(', ')}.`);
    }
  }

  // Teams (`labelIds`) are a fixed set (lib/task-teams.js): unknown ids are dropped.
  if ('labelIds' in patch) patch.labelIds = teamIdsOf(patch.labelIds);

  // `completedAt` is derived, never dictated. A client echoing back the whole task
  // (the edit form does) would otherwise re-send a stale timestamp — or forge one —
  // and the burndown would move under it.
  delete patch.completedAt;
  if ('status' in patch) {
    const wasDone = before.status === 'done';
    const isDone = patch.status === 'done';
    // Only the transition writes. A task edited while already done keeps the moment it
    // actually finished.
    if (isDone && !wasDone) patch.completedAt = new Date().toISOString();
    else if (!isDone && wasDone) patch.completedAt = null;
  }

  const now = new Date().toISOString();
  if (opts.cascade && 'status' in patch && patch.status !== before.status) {
    const moves = cascadeStatus(tasks, taskId, before.status, patch.status);
    for (let i = 0; i < tasks.length; i++) {
      const next = moves[tasks[i].id];
      if (!next) continue;
      const child = tasks[i];
      const childPatch = { status: next, updatedAt: now };
      if (next === 'done' && child.status !== 'done') childPatch.completedAt = now;
      tasks[i] = { ...child, ...childPatch };
      if (Array.isArray(opts.cascaded)) opts.cascaded.push({ id: child.id, before: child });
    }
  }

  tasks[idx] = { ...before, ...patch, updatedAt: now };
  const saved = await saveTasks(slug, version, tasks);

  // Attachments the edit removed leave their byte keys behind. Drop them.
  if (Array.isArray(patch.attachments) || 'cover' in patch) {
    const keptIds = new Set((saved[idx].attachments || []).map(a => a && a.id).filter(Boolean));
    const orphans = (before.attachments || []).filter(a => a && a.id && !keptIds.has(a.id));
    const coverGone = before.cover?.stored && !saved[idx].cover?.stored;
    if (orphans.length || coverGone) {
      await deleteTasksMedia(slug, version, [{
        id: taskId,
        attachments: orphans,
        cover: coverGone ? before.cover : null,
      }]);
    }
  }

  return saved[idx];
  });
}

async function deleteTask(slug, version, taskId) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const toDelete = new Set([taskId]);

  let changed = true;
  while (changed) {
    changed = false;
    tasks.forEach(t => {
      if (t.parentId && toDelete.has(t.parentId) && !toDelete.has(t.id)) {
        toDelete.add(t.id);
        changed = true;
      }
    });
  }

  const removed = tasks.filter(t => toDelete.has(t.id));
  await saveTasks(slug, version, tasks.filter(t => !toDelete.has(t.id)));
  // Attachment bytes and activity logs live outside the list, so dropping the task no
  // longer drops them. Both go here.
  await deleteTasksMedia(slug, version, removed);
  const hist = [...toDelete].map(id => `taskhistory:${slug}:${version || '__root'}:${id}`);
  for (let i = 0; i < hist.length; i += 200) await getKv().del(...hist.slice(i, i + 200));
  return toDelete.size;
  });
}

async function reorderTask(slug, version, taskId, direction) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const task = tasks.find(t => t.id === taskId);
  if (!task) return null;

  const siblings = tasks
    .filter(t => (t.parentId || null) === (task.parentId || null))
    .sort((a, b) => a.order - b.order);

  const idx = siblings.findIndex(t => t.id === taskId);

  if (direction === 'up' && idx > 0) {
    const prev = tasks.find(t => t.id === siblings[idx - 1].id);
    const curr = tasks.find(t => t.id === taskId);
    [prev.order, curr.order] = [curr.order, prev.order];
  } else if (direction === 'down' && idx < siblings.length - 1) {
    const next = tasks.find(t => t.id === siblings[idx + 1].id);
    const curr = tasks.find(t => t.id === taskId);
    [next.order, curr.order] = [curr.order, next.order];
  }

  await saveTasks(slug, version, tasks);
  return computeNumbers(tasks);
  });
}

async function moveTask(slug, version, taskId, targetId, position) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const task = tasks.find(t => t.id === taskId);
  const target = tasks.find(t => t.id === targetId);
  if (!task || !target || taskId === targetId) return computeNumbers(tasks);

  function getDescendants(id) {
    const set = new Set();
    const q = [id];
    while (q.length) {
      const cur = q.shift();
      for (const t of tasks) {
        if (t.parentId === cur && !set.has(t.id)) { set.add(t.id); q.push(t.id); }
      }
    }
    return set;
  }

  const descendants = getDescendants(taskId);

  if (position === 'child') {
    if (descendants.has(targetId)) return computeNumbers(tasks);
    const siblings = tasks.filter(t => (t.parentId || null) === targetId && t.id !== taskId);
    const maxOrder = siblings.length > 0 ? Math.max(...siblings.map(t => t.order)) : -1;
    task.parentId = targetId;
    task.order = maxOrder + 1;
  } else {
    const newParentId = target.parentId || null;
    if (newParentId === taskId || (newParentId !== null && descendants.has(newParentId))) return computeNumbers(tasks);
    const siblings = tasks
      .filter(t => (t.parentId || null) === newParentId && t.id !== taskId)
      .sort((a, b) => a.order - b.order);
    const targetIdx = siblings.findIndex(t => t.id === targetId);
    if (targetIdx === -1) return computeNumbers(tasks);
    const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
    siblings.splice(insertAt, 0, task);
    task.parentId = newParentId;
    siblings.forEach((t, i) => { const x = tasks.find(u => u.id === t.id); if (x) x.order = i; });
  }

  await saveTasks(slug, version, tasks);
  return computeNumbers(tasks);
  });
}

// Bulk-restore parentId/order for a set of tasks. Used by the tree "undo" to revert
// a drag-move to the exact pre-move layout captured on the client.
async function restorePositions(slug, version, positions) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const byId = {};
  tasks.forEach(t => { byId[t.id] = t; });
  for (const p of positions || []) {
    const t = byId[p.id];
    if (!t) continue;
    t.parentId = p.parentId || null;
    if (typeof p.order === 'number') t.order = p.order;
  }
  await saveTasks(slug, version, tasks);
  return computeNumbers(tasks);
  });
}

// Reassign boardOrder (kanban within-column ordering) for the given ids in sequence.
// Kept separate from `order` so reordering a board column never disturbs tree numbering.
async function reorderBoard(slug, version, status, orderedIds) {
  return withTaskLock(slug, version, async () => {
  const tasks = await loadTasks(slug, version);
  const pos = {};
  orderedIds.forEach((id, i) => { pos[id] = i; });
  tasks.forEach(t => { if (t.id in pos) t.boardOrder = pos[t.id]; });
  await saveTasks(slug, version, tasks);
  return computeNumbers(tasks);
  });
}

// Every redis key one task list may occupy, in either format (version delete).
const listStorageKeys = k => [seqKey(k), k, revKey(k), hKey(k), idsKey(k), chgKey(k), fromKey(k)];

// For lib/task-storage-admin.js only (convert / revert / verify).
const storage = {
  rawKv, hKey, idsKey, seqKey, chgKey, fromKey, revKey, IDS_MARK, hashFull, materialize, cacheDrop, newRev,
  currentLock: k => heldLocks.getStore()?.get(k),
};

module.exports = { storage, listStorageKeys, taskListKeys, readTaskLists, listTasks, listTasksByVersion, statusCounts, remapStatus, getTask, createTask, updateTask, deleteTask, reorderTask, moveTask, restorePositions, reorderBoard, withTaskLock, loadTasks, saveTasks, normalizePoints, TaskIdError, TaskPointsError, TaskStatusError, TaskConflictError, TaskLockError, TaskListTooLargeError, MAX_LIST_BYTES, REPLAYED };
