import { getProject, listLabels } from '../../../../lib/prd-store'
import { teamForName } from '../../../../lib/task-teams'
import { createTask } from '../../../../lib/task-store'
import { requirePermission, requireProjectAccess } from '../../../../lib/require-permission'
import { getSessionUser } from '../../../../lib/session'
import { isLeadUser } from '../../../../lib/roles'
import { knownPeople, namesOf } from '../../../../lib/assignee-check'
import { needsPoints, snapToFibonacci } from '../../../../lib/story-points'
import { needsHours, normalizeHours } from '../../../../lib/subtask-hours'
import { REVIEW_STATUS, openSubtasks } from '../../../../lib/review-gate'

// Only people added in the task manager can be assigned (lib/assignee-check.js). An
// import from elsewhere carries other names: those are dropped, the task still lands,
// and the reply lists what was dropped.
async function peopleFilter() {
  const people = await knownPeople()
  const dropped = new Set()
  const keep = list => namesOf(list).filter(n => people.has(n) || (dropped.add(n), false))
  keep.dropped = () => [...dropped]
  return keep
}

// A story needs points before it moves past To do (lib/story-points.js). An imported
// story with a started status and no points lands in To Do instead; the reply counts them.
function pointsGate() {
  let moved = 0
  const gate = (status, task) => (needsPoints(status, task) ? (moved++, 'todo') : status)
  gate.moved = () => moved
  return gate
}

// Import carries labels by id or by name, `;`-separated in CSV. Names because a
// spreadsheet exported from anywhere else has names in it, not our ids — and
// labels are mandatory on create, so an importer with no way to supply them would
// simply be an importer that no longer works.
function resolveLabelIds(raw, labels) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '').split(';').map(s => s.trim()).filter(Boolean)
  const byId = new Map(labels.map(l => [l.id, l.id]))
  const byName = new Map(labels.map(l => [l.name.toLowerCase(), l.id]))
  const out = []
  for (const v of list) {
    // Team id or name; old label names map too (Web → Frontend, UI/UX → Design).
    const id = byId.get(v) || byName.get(String(v).toLowerCase()) || teamForName(v)
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

function parseCSVLine(line) {
  const result = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++ }
      else inQuotes = !inQuotes
    } else if (char === ',' && !inQuotes) {
      result.push(current); current = ''
    } else {
      current += char
    }
  }
  result.push(current)
  return result
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end()

  const { slug, version } = req.query

  // Same hole export.js had, on the write side: anyone who could guess a slug could
  // bulk-create tasks in that project. Gated like POST /tasks.
  if (!await requireProjectAccess(slug, req, res)) return
  if (!await requirePermission('task:create', slug)(req, res)) return
  // An import always builds its trees from the root down — every CSV row and every
  // top-level JSON entry is a main task. A regular user may not create those, so the
  // whole import is refused rather than half of it silently dropped.
  // See lib/task-nesting.js.
  // Leads only — QA may add stories one at a time, not bulk-import them.
  if (!isLeadUser(getSessionUser(req) || {})) {
    return res.status(403).json({ error: 'Importing creates stories in bulk, which is for team leads, managers and admins. Ask one of them to run this import.' })
  }

  const project = await getProject(slug)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const { format, content, data } = req.body || {}

  const labels = await listLabels(slug).catch(() => [])

  if (format === 'csv') {
    if (!content) return res.status(400).json({ error: 'content required for CSV import' })

    const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().split('\n')
    if (lines.length < 2) return res.status(400).json({ error: 'CSV must have a header row and at least one data row' })

    const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase().trim())
    const rows = []

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue
      const values = parseCSVLine(line)
      const row = {}
      headers.forEach((h, j) => { row[h] = values[j] !== undefined ? values[j].trim() : '' })
      if (!row.title) continue
      rows.push({ line: i + 1, row, labelIds: resolveLabelIds(row.teams || row.team || row.labels || row.label, labels) })
    }


    const created = []
    const keep = await peopleFilter()
    const gate = pointsGate()
    for (const { row, labelIds } of rows) {
      const points = snapToFibonacci(row.points ?? row.storypoints ?? row['story_points'])
      const task = await createTask(slug, version || null, {
        title: row.title,
        description: row.description || '',
        status: gate(row.status || 'todo', { parentId: null, points }),
        points,
        priority: row.priority || 'medium',
        assignees: keep(row.assignees ? row.assignees.split(';') : []),
        startDate: row.startdate || row['start_date'] || null,
        dueDate: row.duedate || row['due_date'] || null,
        // Category id as stored, not the display name — an id that has no
        // definition here still shows up in a flagged rail rather than vanishing.
        category: row.category || null,
        labelIds,
      })
      created.push(task)
    }

    return res.status(200).json({ created: created.length, tasks: created, droppedAssignees: keep.dropped(), movedToTodo: gate.moved() })
  }

  // JSON import
  if (!data) return res.status(400).json({ error: 'data required for JSON import' })

  const tasksToImport = Array.isArray(data)
    ? data
    : (data.tasks?.__root || (data.tasks && Array.isArray(data.tasks) ? data.tasks : []))

  if (!Array.isArray(tasksToImport)) return res.status(400).json({ error: 'Invalid tasks format — expected array or { tasks: { __root: [] } }' })

  const resolved = tasksToImport.map((t, i) => ({
    t,
    index: i,
    labelIds: resolveLabelIds(t.labelIds || t.teams || t.labels, labels),
  }))


  const created = []
  const idMap = {}
  const keep = await peopleFilter()
  const gate = pointsGate()
  // A story goes to QA Review only once its sub-tasks are finished (lib/review-gate.js):
  // one arriving in review with open sub-tasks lands in In Progress; the reply counts them.
  const heldFromReview = new Set(tasksToImport
    .filter(t => t && t.id && !t.parentId && t.status === REVIEW_STATUS && openSubtasks(t.id, tasksToImport).length)
    .map(t => t.id))

  // An unfinished sub-task without hours comes in as Not started, where it stays until
  // someone adds them (lib/subtask-hours.js). Finished ones keep their status: history.
  let withoutHours = 0

  for (const { t, labelIds } of resolved) {
    const parentId = t.parentId ? (idMap[t.parentId] || null) : null
    const points = snapToFibonacci(t.points)
    const hours = parentId ? normalizeHours(t.hours) : null
    let status = gate(heldFromReview.has(t.id) ? 'in-progress' : (t.status || 'todo'), { parentId, points })
    if (status !== 'done' && needsHours(status, { parentId, hours })) { status = 'todo'; withoutHours++ }
    const newTask = await createTask(slug, version || null, {
      title: t.title || 'Untitled',
      description: t.description || '',
      status,
      points,
      hours,
      priority: t.priority || 'medium',
      assignees: keep(t.assignees || (t.assignee ? [t.assignee] : [])),
      startDate: t.startDate || null,
      dueDate: t.dueDate || null,
      category: t.category || null,
      parentId,
      labelIds,
    })
    if (t.id) idMap[t.id] = newTask.id
    created.push(newTask)
  }

  return res.status(200).json({ created: created.length, tasks: created, droppedAssignees: keep.dropped(), movedToTodo: gate.moved(), heldFromReview: heldFromReview.size, withoutHours })
}
