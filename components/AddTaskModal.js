import { useCallback, useEffect, useMemo, useState } from 'react'
import { isRetired } from '../lib/obsolete'
import TaskForm, { blankForm } from './TaskForm'
import { apiFetch } from '../lib/api-fetch'
import { assigneesUrl, accessUrl } from '../lib/config-cache'
import { useColumns } from '../lib/kanban-columns'
import { useCategories } from '../lib/categories'
import { useEpics } from '../lib/epics'
import { scopeUserToProject } from '../lib/scoped-user'
import { hasPerm, isNestingCapped } from '../lib/client-permissions'

// "+ Add task" from My tasks: pick where the task goes, then the usual TaskForm.
//
//   project   — the projects the account can see (GET /api/projects)
//   under     — a story from any of the project's task lists (the new task is its
//               sub-task and lands in that story's list), or, for leads, "New story"
//   task list — only for a new story: the default list or one PRD version
//
// Same rules as everywhere else, checked again by the server: task:create on the
// project; devs/QA/designers add sub-tasks only (isNestingCapped / lib/task-nesting.js);
// a project with labels needs one. The new task is assigned to the creator by default.
const NEW_STORY = '__story'

function listUrl(slug, version) {
  return version ? `/api/projects/${slug}/versions/${encodeURIComponent(version)}/tasks` : `/api/projects/${slug}/tasks`
}

export default function AddTaskModal({ currentUser, defaultProject = '', onClose, onCreated }) {
  const [projects, setProjects] = useState(null)
  const [slug, setSlug] = useState('')
  const [versions, setVersions] = useState([])
  const [version, setVersion] = useState('')
  const [tasks, setTasks] = useState(null)
  const [under, setUnder] = useState('')
  const [storyQuery, setStoryQuery] = useState('')
  const [access, setAccess] = useState(null)
  const [labels, setLabels] = useState([])
  const [assignees, setAssignees] = useState([])
  const [error, setError] = useState('')
  const columns = useColumns(slug)
  const categories = useCategories(slug)
  const { epics } = useEpics(slug)

  useEffect(() => {
    apiFetch('/api/projects').then(r => (r.ok ? r.json() : [])).then(list => {
      const open = (Array.isArray(list) ? list : []).filter(p => p.status !== 'archived')
      setProjects(open)
      const pick = open.find(p => p.slug === defaultProject) || (open.length === 1 ? open[0] : null)
      if (pick) setSlug(pick.slug)
    }).catch(() => setProjects([]))
    apiFetch(assigneesUrl()).then(r => (r.ok ? r.json() : [])).then(a => setAssignees(Array.isArray(a) ? a : [])).catch(() => {})
  }, [defaultProject])

  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape' && !e.defaultPrevented) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Project picked: its versions, labels and the caller's access there.
  useEffect(() => {
    setVersions([]); setAccess(null); setLabels([]); setUnder(''); setError('')
    if (!slug) return
    const p = (projects || []).find(x => x.slug === slug)
    setVersion(p?.latestVersion || '')
    apiFetch(`/api/projects/${slug}/versions`).then(r => (r.ok ? r.json() : [])).then(v => setVersions(Array.isArray(v) ? v.map(x => x.version) : [])).catch(() => {})
    apiFetch(accessUrl(slug)).then(r => (r.ok ? r.json() : null)).then(setAccess).catch(() => {})
    apiFetch(`/api/projects/${slug}/labels`).then(r => (r.ok ? r.json() : [])).then(l => setLabels(Array.isArray(l) ? l : [])).catch(() => {})
  }, [slug, projects])

  // Every list's stories (slim picker rows, stories only, each stamped with its
  // version), so a dev finds their story without knowing which version tab it lives on.
  useEffect(() => {
    setTasks(null); setUnder('')
    if (!slug) return
    apiFetch(`/api/projects/${slug}/tasks?allVersions=1&fields=picker&roots=1`).then(r => (r.ok ? r.json() : [])).then(l => setTasks(Array.isArray(l) ? l : [])).catch(() => setTasks([]))
  }, [slug])

  const scoped = useMemo(() => scopeUserToProject(currentUser, access), [currentUser, access])
  const canCreate = !!access && hasPerm(scoped, 'task:create')
  const canStory = canCreate && !isNestingCapped(scoped)

  const prefix = (projects || []).find(p => p.slug === slug)?.taskPrefix || ''
  // What a story is called on the board: ENG-1390, else #1390, else its tree number.
  const storyId = useCallback(t => (t.seq != null ? (prefix ? `${prefix}-${t.seq}` : `#${t.seq}`) : (t.number ? `#${t.number}` : '')), [prefix])

  // Open stories, newest version first, newest story first within it.
  const allStories = useMemo(() => (tasks || [])
    .filter(t => !t.parentId && !isRetired(t) && t.status !== 'done')
    .sort((a, b) => String(b.version || '').localeCompare(String(a.version || ''), undefined, { numeric: true })
      || (Number(b.seq) || 0) - (Number(a.seq) || 0)), [tasks])

  // Every word must match somewhere: ID (ENG-1390 / 1390), tree number, title, version.
  const stories = useMemo(() => {
    const words = storyQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return allStories
    return allStories.filter(t => {
      const hay = `${storyId(t)} ${t.seq ?? ''} ${t.number || ''} ${t.title || ''} v${t.version || ''}`.toLowerCase()
      return words.every(w => hay.includes(w))
    })
  }, [allStories, storyQuery, storyId])
  const SHOW = 50
  const [hi, setHi] = useState(0) // highlighted result, for the arrow keys
  useEffect(() => { setHi(0) }, [storyQuery, slug])
  useEffect(() => { document.querySelector('.addtask-result.is-hi')?.scrollIntoView({ block: 'nearest' }) }, [hi])

  const key = t => `${t.version || ''}:${t.id}`
  const parent = under && under !== NEW_STORY ? (tasks || []).find(t => key(t) === under) : null
  // A sub-task goes into its story's list; a new story into the list picked below.
  const target = parent ? (parent.version || '') : version
  const ready = slug && canCreate && (under === NEW_STORY ? canStory : !!parent)

  async function save(form, opts = {}) {
    setError('')
    const body = {
      ...form,
      parentId: parent ? parent.id : null,
      category: form.category || null,
      epicIds: parent ? [] : (Array.isArray(form.epicIds) ? form.epicIds : []),
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      numberOverride: form.numberOverride || null,
      points: form.points === '' || form.points == null ? null : Number(form.points),
    }
    const res = await apiFetch(listUrl(slug, target), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const d = await res.json().catch(() => ({}))
    if (!res.ok) { setError(d.error || 'Could not add the task.'); return }
    onCreated?.({ ...d, project: slug, version: target || null }, { keepOpen: !!opts.keepOpen })
    if (!opts.keepOpen) onClose()
  }

  const initial = useMemo(() => ({
    ...blankForm(),
    status: parent ? 'todo' : 'backlog',
    assignees: currentUser?.name ? [currentUser.name] : [],
  }), [parent, currentUser])

  return (
    <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="kanban-modal addtask-modal" role="dialog" aria-modal="true" aria-label="Add task">
        <div className="kanban-modal-header">
          <span>Add task</span>
          <button className="kanban-modal-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
        </div>
        <div className="addtask-body">
          <div className="addtask-where">
            <label className="addtask-field">
              <span>Project</span>
              <select className="form-input" value={slug} onChange={e => setSlug(e.target.value)}>
                <option value="">{projects === null ? 'Loading…' : 'Choose a project'}</option>
                {(projects || []).map(p => <option key={p.slug} value={p.slug}>{p.name || p.slug}</option>)}
              </select>
            </label>
          </div>

          {slug && access && !canCreate && (
            <div className="qa-hint">You can't add tasks in this project.</div>
          )}

          {slug && canCreate && (
            <div className="addtask-field addtask-under">
              <span>Add it under</span>
              {under ? (
                // Chosen: show it, with a way back to the search.
                <div className="addtask-picked">
                  <span className="addtask-picked-text">
                    {parent
                      ? <>{storyId(parent) && <span className="my-id">{storyId(parent)}</span>}{parent.title}{parent.version && <span className="addtask-ver">v{parent.version}</span>}</>
                      : <strong>New story (no parent)</strong>}
                  </span>
                  <button type="button" className="btn-ghost" onClick={() => setUnder('')}>Change</button>
                </div>
              ) : (
                <div className="addtask-search">
                  <input
                    className="form-input"
                    autoFocus
                    placeholder={tasks === null ? 'Loading stories…' : 'Search by ID (ENG-1390), title or version…'}
                    value={storyQuery}
                    disabled={tasks === null}
                    onChange={e => setStoryQuery(e.target.value)}
                    onKeyDown={e => {
                      const n = Math.min(stories.length, SHOW)
                      if (e.key === 'ArrowDown') { e.preventDefault(); setHi(i => Math.min(i + 1, n - 1)) }
                      else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(i => Math.max(i - 1, 0)) }
                      else if (e.key === 'Enter' && n) { e.preventDefault(); setUnder(key(stories[hi])) }
                    }}
                    aria-label="Search stories"
                  />
                  {tasks !== null && (
                    <ul className="addtask-results" role="listbox">
                      {canStory && (
                        <li><button type="button" className="addtask-result addtask-result--new" onClick={() => setUnder(NEW_STORY)}>+ New story (no parent)</button></li>
                      )}
                      {stories.slice(0, SHOW).map((t, i) => (
                        <li key={key(t)}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={i === hi}
                            className={`addtask-result${i === hi ? ' is-hi' : ''}`}
                            onMouseEnter={() => setHi(i)}
                            onClick={() => setUnder(key(t))}
                          >
                            {storyId(t) && <span className="my-id">{storyId(t)}</span>}
                            <span className="addtask-result-title">{t.title}</span>
                            {t.version && <span className="addtask-ver">v{t.version}</span>}
                          </button>
                        </li>
                      ))}
                      {!stories.length && <li className="addtask-empty">{storyQuery ? 'No open story matches.' : 'This project has no open stories yet.'}</li>}
                    </ul>
                  )}
                  {stories.length > SHOW && <small className="addtask-note">Showing {SHOW} of {stories.length} — keep typing to narrow it down.</small>}
                </div>
              )}
              {!canStory && <small className="addtask-note">You add sub-tasks to a story — stories are added by team leads, managers and admins.</small>}
              {parent && <small className="addtask-note">Goes into {parent.version ? `the v${parent.version} list` : 'the default list'}, with its story.</small>}
            </div>
          )}

          {slug && canStory && under === NEW_STORY && (
            <label className="addtask-field">
              <span>Task list</span>
              <select className="form-input" value={version} onChange={e => setVersion(e.target.value)}>
                <option value="">All tasks (default list)</option>
                {versions.map(v => <option key={v} value={v}>v{v}</option>)}
              </select>
            </label>
          )}

          {error && <div className="kanban-col-error">{error}</div>}

          {ready && (
            <TaskForm
              key={`${slug}:${target}:${under}`}
              initial={initial}
              onSave={save}
              onCancel={onClose}
              label={parent ? 'Add sub-task' : 'Add story'}
              titlePlaceholder={parent ? 'Sub-task title *' : 'Story title *'}
              assignees={assignees}
              showCreator
              currentUser={currentUser}
              allowAddAnother
              columns={columns}
              categories={categories}
              labels={labels}
              requireLabel
              epics={epics}
              showEpic={!parent}
              isSubtask={!!parent}
              isNew
            />
          )}
        </div>
      </div>
    </div>
  )
}
