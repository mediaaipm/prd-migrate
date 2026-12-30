const { requireProjectAccess, requirePermission, hasPermission } = require('../../../../lib/require-permission')
const { logAudit, getAuditUser } = require('../../../../lib/audit-log')
const { recordTaskUpdate, recordTaskHistory } = require('../../../../lib/task-history-store')
const { getSessionUser } = require('../../../../lib/session')
const { isLeadUser } = require('../../../../lib/roles')
const { qaQueue, qaVerdict, notifyVerdict, QaError } = require('../../../../lib/qa-store')
const { resolveTaskVersion } = require('../../../../lib/task-move-version')
const { filterQueue } = require('../../../../lib/qa-filter')

// The QA board (lib/qa-store.js).
//   GET   stories waiting for QA, sub-tasks in In review (`tasks`, view only), stories passed on dev (still in review), sent back for rework,
//         passed in the last 14 days.
//         Anyone who can see the project's tasks.
//         ?tab=review|tasks|devPassed|rework|passed (+ q, person, sort, limit, cursor) → one
//         filtered page of that tab, plus counts / people (lib/qa-filter.js). Without
//         `tab`: all five lists (MCP qa_queue).
//   POST  { taskId, version, verdict: 'pass'|'dev-pass'|'rework', note, allowUnmet }
//         needs qa:review. Pass → Done; dev-pass → stays in review, flagged as passed
//         on the dev environment; rework → Rework on the current sprint.
export default async function handler(req, res) {
  const { slug } = req.query
  if (!await requireProjectAccess(slug, req, res)) return

  if (req.method === 'GET') {
    if (!await requirePermission('task:view', slug)(req, res)) return
    const [queue, canReview] = await Promise.all([qaQueue(slug), hasPermission(req, 'qa:review', slug)])
    if (req.query.tab) return res.status(200).json({ ...filterQueue(queue, req.query), canReview })
    return res.status(200).json({ ...queue, canReview })
  }

  if (req.method === 'POST') {
    if (!await requirePermission('qa:review', slug)(req, res)) return
    const body = req.body || {}
    if (typeof body.taskId !== 'string' || !body.taskId) return res.status(400).json({ error: 'taskId required' })
    const me = getSessionUser(req) || {}
    const actor = getAuditUser(req)
    // No version given: whichever list holds the story (lib/task-move-version.js).
    const v = await resolveTaskVersion(slug, typeof body.version === 'string' && body.version ? body.version : null, body.taskId)
    let out
    try {
      out = await qaVerdict(slug, {
        taskId: body.taskId,
        version: v,
        verdict: body.verdict,
        note: body.note,
        allowUnmet: body.allowUnmet === true,
      }, { name: actor?.name || me.name, lead: isLeadUser(me) })
    } catch (e) {
      if (e instanceof QaError) return res.status(e.status).json({ error: e.message, code: e.code, unmet: e.unmet })
      if (e && e.code === 'TASK_CONFLICT') return res.status(409).json({ error: e.message })
      if (e && e.code === 'TASK_LOCK') return res.status(503).json({ error: e.message })
      throw e
    }
    const { task, before, cascaded, placement, note } = out
    const verdict = body.verdict
    const kind = { pass: 'passed', 'dev-pass': 'dev_passed', rework: 'rework' }[verdict]
    await Promise.all([
      verdict === 'dev-pass' ? null : recordTaskUpdate(slug, v, task.id, actor, before, { status: task.status }),
      recordTaskHistory(slug, v, task.id, { action: `qa_${kind}`, actor, meta: { note: note || null } }),
      ...cascaded.map(c => recordTaskUpdate(slug, v, c.id, actor, c.before, { status: 'done' })),
    ])
    await logAudit(req, { pass: 'qa_pass', 'dev-pass': 'qa_dev_pass', rework: 'qa_rework' }[verdict], 'task', {
      slug, version: v, taskId: task.id, title: task.title, note: note || undefined,
      sprint: placement?.sprint?.id, cascadedTaskIds: cascaded.length ? cascaded.map(c => c.id) : undefined,
    })
    await notifyVerdict(slug, v, before, verdict, actor?.name || me.name, note || '')
    return res.status(200).json({
      ok: true,
      status: task.status,
      closedSubtasks: cascaded.length,
      sprint: placement?.sprint || null,
      movedToSprint: !!placement?.moved,
      sprintNote: placement?.reason || null,
    })
  }

  res.status(405).end()
}
