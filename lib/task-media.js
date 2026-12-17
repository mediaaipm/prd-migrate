// File attachments and cover images were removed (2026-12-17). What is left here:
//
//   - stripTaskMedia(s): every route that returns task objects leaves out the
//     `attachments` / `cover` fields of tasks not yet cleaned up.
//   - offloadTaskMedia(s): runs inside saveTasks(), so no write path — create, update,
//     import, snapshot restore — can store image bytes again. Inline data is dropped
//     from the task; existing references are left for the cleanup.
//   - deleteTasksMedia / attKey: drop the old byte keys (`taskatt:{slug}:{ver}:{task}:{att}`)
//     when a task or project is deleted.
//
// Admin → Task storage → Database cleanup → Attachments (lib/task-storage-admin.js)
// deletes every `taskatt:` key and the fields from every task.

const { Redis } = require('@upstash/redis')
let _kv
function getKv() {
  if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true })
  return _kv
}

// One redis key per attachment, holding just the data URL string (legacy).
function attKey(slug, version, taskId, attId) {
  return `taskatt:${slug}:${version || '__root'}:${taskId}:${attId}`
}

// A legacy cover that carried its own bytes lived under this attachment id.
const COVER_ATT_ID = '__cover'

function isDataUrl(v) {
  return typeof v === 'string' && v.startsWith('data:')
}

function stripTaskMedia(task) {
  if (!task || typeof task !== 'object') return task
  if (!('attachments' in task) && !('cover' in task)) return task
  const { attachments, cover, ...rest } = task
  return rest
}

function stripTasksMedia(tasks) {
  if (!Array.isArray(tasks)) return tasks
  return tasks.map(t => stripTaskMedia(t))
}

async function offloadTaskMedia(slug, version, task) {
  if (!task || typeof task !== 'object' || !task.id) return task
  let out = task
  if (Array.isArray(task.attachments)) {
    const dirty = task.attachments.some(a => !a || typeof a !== 'object' || !a.id || a.url !== undefined || a.dataUrl !== undefined)
    if (dirty) {
      out = {
        ...out,
        attachments: task.attachments
          .filter(a => a && typeof a === 'object' && a.id && !isDataUrl(a.dataUrl))
          .map(({ url, dataUrl, ...rest }) => rest),
      }
    }
  }
  const cover = task.cover
  if (cover && typeof cover === 'object' && (cover.dataUrl !== undefined || cover.url !== undefined)) {
    out = { ...out, cover: cover.attId ? { attId: cover.attId } : cover.stored ? { attId: null, stored: true } : null }
  }
  return out
}

async function offloadTasksMedia(slug, version, tasks) {
  if (!Array.isArray(tasks)) return tasks
  const out = []
  for (const t of tasks) out.push(await offloadTaskMedia(slug, version, t))
  return out
}

// Drop the byte keys of tasks that no longer exist. Best-effort: an orphaned key
// costs storage, never correctness (the cleanup sweeps any left over).
async function deleteTasksMedia(slug, version, tasks) {
  const keys = []
  for (const t of tasks || []) {
    if (!t || !t.id) continue
    for (const att of t.attachments || []) {
      if (att && att.id) keys.push(attKey(slug, version, t.id, att.id))
    }
    if (t.cover && !t.cover.attId && t.cover.stored) keys.push(attKey(slug, version, t.id, COVER_ATT_ID))
  }
  if (!keys.length) return 0
  try { await getKv().del(...keys) } catch { return 0 }
  return keys.length
}

module.exports = {
  COVER_ATT_ID,
  attKey,
  isDataUrl,
  stripTaskMedia,
  stripTasksMedia,
  offloadTaskMedia,
  offloadTasksMedia,
  deleteTasksMedia,
}
