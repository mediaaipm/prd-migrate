import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from './api-fetch'
import { markSprintComplete, sprintComplete } from './sprint-complete'

// Client side of lib/sprint-store.js. Server is truth; every write broadcasts so the
// Sprints page tabs and the Backlog refetch together.

const CHANGE_EVENT = 'sprints-change'

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export const SPRINT_STATUS = {
  planned:   { label: 'Planned',   tint: 'slate' },
  active:    { label: 'Active',    tint: 'blue' },
  completed: { label: 'Completed', tint: 'green' },
}

export function notifySprintsChanged(slug) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { slug } }))
}

// canManage = create / edit / start / complete sprints (project:update);
// canPlan = add / move / remove stories (project:update or sprint:plan).
const EMPTY = { sprints: [], config: null, velocity: null, today: null, canManage: false, canPlan: false, canDeleteCompleted: false }

export function useSprints(slug) {
  const [state, setState] = useState({ ...EMPTY, loading: true, error: '', forbidden: false })

  const reload = useCallback(() => {
    if (!slug) return Promise.resolve()
    return apiFetch(`/api/projects/${slug}/sprint`)
      .then(async r => {
        if (r.status === 403) { setState(s => ({ ...s, loading: false, forbidden: true })); return }
        const data = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(data.error || 'Failed to load sprints')
        setState({ ...EMPTY, ...data, loading: false, error: '', forbidden: false })
      })
      .catch(e => setState(s => ({ ...s, loading: false, error: e.message })))
  }, [slug])

  useEffect(() => {
    reload()
    const onChange = e => { if (!e.detail || e.detail.slug === slug) reload() }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [slug, reload])

  return { ...state, reload }
}

async function send(slug, url, method, body) {
  const res = await apiFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
  notifySprintsChanged(slug)
  return data
}

const base = slug => `/api/projects/${slug}/sprint`
const one = (slug, id) => `${base(slug)}?id=${encodeURIComponent(id)}`

export const createSprint = (slug, fields) => send(slug, base(slug), 'POST', fields)
export const updateSprint = (slug, id, fields) => send(slug, one(slug, id), 'PUT', fields)
export const deleteSprint = (slug, id) => send(slug, one(slug, id), 'DELETE')
export const startSprint = (slug, id) => send(slug, one(slug, id), 'PATCH', { action: 'start' })
export const completeSprint = (slug, id, review) => send(slug, one(slug, id), 'PATCH', { action: 'complete', review })
export const addStoriesToSprint = (slug, id, storyIds) => send(slug, one(slug, id), 'PATCH', { action: 'addStories', storyIds })
export const removeStoriesFromSprint = (slug, id, storyIds) => send(slug, one(slug, id), 'PATCH', { action: 'removeStories', storyIds })

export async function fetchSprintConfig(slug) {
  const res = await apiFetch(`/api/projects/${slug}/sprint-config`)
  if (!res.ok) throw new Error('Failed to load the sprint cadence')
  return res.json()
}
export const saveSprintConfig = (slug, config) => send(slug, `/api/projects/${slug}/sprint-config`, 'PUT', config)

// --- Display helpers -----------------------------------------------------------------

// "2-week sprints, Monday → Friday · auto-rollover on"
export function cadenceLabel(c) {
  if (!c) return ''
  const days = `${WEEKDAYS[c.startDay]} → ${WEEKDAYS[c.endDay]}`
  const auto = c.autoRollover ? `closes at the end of ${WEEKDAYS[c.endDay]}, unfinished stories roll over automatically` : 'rollover when completed'
  return `${c.lengthWeeks}-week sprints, ${days} · ${auto}`
}

export function fmtDay(iso, withYear = false) {
  if (!iso) return ''
  return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) })
}

export function dateRange(s) {
  if (!s?.startDate && !s?.endDate) return 'No dates'
  return `${fmtDay(s.startDate) || '…'} → ${fmtDay(s.endDate, true) || '…'}`
}

// Calendar days left including today, from the server's notion of today.
export function daysLeft(endDate, today) {
  if (!endDate || !today) return null
  return Math.round((new Date(`${endDate}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000) + 1
}

// Where a running sprint stands: `{ text, late }`, or null without dates. One started
// before its first day (Start now) says when that day is, not a misleading "days left".
export function sprintTimeLeft(sprint, today) {
  const left = daysLeft(sprint?.endDate, today)
  if (left == null) return null
  const days = n => `${n} day${n === 1 ? '' : 's'}`
  const startsIn = sprint.startDate && today ? daysLeft(sprint.startDate, today) - 1 : 0
  if (startsIn > 0) return { text: `starts in ${days(startsIn)}`, late: false }
  if (left <= 0) return { text: 'past its end date — closes at the next rollover', late: true }
  return { text: left === 1 ? 'last day' : `${days(left)} left`, late: left <= 2 }
}

export const pointsOf = t => { const n = Number(t && t.points); return Number.isFinite(n) && n > 0 ? n : 1 }

// Story-level progress for one sprint: stories done, tasks done, points done. "Done"
// here = Done, or a story in QA review with its subtree (lib/sprint-complete.js).
// `tasks` / `tasksDone` include the stories themselves — a "tasks" label on screen
// shows them minus `stories` / `storiesDone`.
export function sprintProgress(sprint) {
  const stories = markSprintComplete(sprint?.stories || [])
  const tasks = markSprintComplete(sprint?.tasks || [])
  const doneTasks = tasks.filter(sprintComplete)
  return {
    stories: stories.length,
    storiesDone: stories.filter(sprintComplete).length,
    tasks: tasks.length,
    tasksDone: doneTasks.length,
    points: tasks.reduce((n, t) => n + pointsOf(t), 0),
    pointsDone: doneTasks.reduce((n, t) => n + pointsOf(t), 0),
  }
}

// Open sprints (planned/active) + which one holds each story, light: the task card and
// the list's Sprint column. `?slim=1` skips the task expansion the sprint page needs.
export function useSprintIndex(slug) {
  const [state, setState] = useState({ sprints: [], canManage: false, canPlan: false, byStory: {}, loaded: false })
  const reload = useCallback(() => {
    if (!slug) return
    apiFetch(`/api/projects/${slug}/sprint?slim=1`)
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (!d) { setState(s => ({ ...s, loaded: true })); return }
        const byStory = {}
        for (const s of d.sprints || []) if (s.status !== 'completed') for (const id of s.storyIds || []) byStory[id] = s
        setState({ sprints: d.sprints || [], canManage: !!d.canManage, canPlan: !!(d.canPlan ?? d.canManage), byStory, loaded: true })
      })
      .catch(() => setState(s => ({ ...s, loaded: true })))
  }, [slug])
  useEffect(() => {
    reload()
    const onChange = e => { if (!e.detail || e.detail.slug === slug) reload() }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [slug, reload])
  return { ...state, reload }
}
