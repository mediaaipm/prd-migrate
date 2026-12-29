import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTaskSearch } from '../lib/use-task-search'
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
// project; devs/designers add sub-tasks only (isNestingCapped / lib/task-nesting.js);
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
  const [under, setUnder] = useState('')
  const [picked, setPicked] = useState(null) // the chosen story's row (results change as you type)
  const [storyQuery, setStoryQuery] = useState('')
  const [access, setAccess] = useState(null)
  const [labels, setLabels] = useState([])
  const [assignees, setAssignees] = useState([])
  const [error, setError] = useState('')
  const errorRef = useRef(null)
  const listId = useId()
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

  // Open stories from every version list, searched on the server (lib/task-search.js):
  // only the first SHOW matches come back — newest version first, newest story first.
  // Every word must match somewhere: ID (ENG-1390 / 1390), tree number, title, version.
  const SHOW = 50
  useEffect(() => { setUnder(''); setPicked(null) }, [slug])
  const search = useTaskSearch(slug, { kind: 'story', open: '1', assignee: 'all', sort: 'newest', limit: SHOW, q: storyQuery.trim() }, { debounceMs: 200 })
  const tasks = search.items

  const scoped = useMemo(() => scopeUserToProject(currentUser, access), [currentUser, access])
  const canCreate = !!access && hasPerm(scoped, 'task:create')
  const canStory = canCreate && !isNestingCapped(scoped)

  const prefix = (projects || []).find(p => p.slug === slug)?.taskPrefix || ''
  const latestVersion = (projects || []).find(p => p.slug === slug)?.latestVersion || ''
  // What a story is called on the board: ENG-1390, else #1390, else its tree number.
  const storyId = useCallback(t => (t.seq != null ? (prefix ? `${prefix}-${t.seq}` : `#${t.seq}`) : (t.number ? `#${t.number}` : '')), [prefix])

  const stories = tasks || []
  const [hi, setHi] = useState(0) // highlighted result, for the arrow keys
  useEffect(() => { setHi(0) }, [storyQuery, slug])
  useEffect(() => { document.querySelector('.addtask-result.is-hi')?.scrollIntoView({ block: 'nearest' }) }, [hi])
  // A refused save shows its reason next to the form's buttons — bring it into view.
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'nearest' }) }, [error])

  const key = t => `${t.version || ''}:${t.id}`
  const parent = under && under !== NEW_STORY ? picked : null
  const choose = t => { setPicked(t); setUnder(key(t)) }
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
      hours: parent && form.hours !== '' && form.hours != null ? Number(form.hours) : null,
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

  // Assigned to the creator by default — but only someone in the people list can be
  // assigned (the built-in admin is not), or the save would be refused.
  const meAssignable = !!currentUser?.name && (!assignees.length || assignees.some(a => a.name === currentUser.name))
  const initial = useMemo(() => ({
    ...blankForm(),
    status: parent ? 'todo' : 'backlog',
    assignees: meAssignable ? [currentUser.name] : [],
  }), [parent, currentUser, meAssignable])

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

          {slug && !access && <div className="addtask-note" role="status">Checking what you can add here…</div>}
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
                  <button type="button" className="btn-ghost" onClick={() => { setUnder(''); setPicked(null) }}>Change</button>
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
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={tasks !== null}
                    aria-controls={listId}
                    aria-activedescendant={stories.length ? `${listId}-${Math.min(hi, stories.length - 1)}` : undefined}
                    onKeyDown={e => {
                      const n = Math.min(stories.length, SHOW)
                      if (e.key === 'ArrowDown') { e.preventDefault(); setHi(i => Math.min(i + 1, n - 1)) }
                      else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(i => Math.max(i - 1, 0)) }
                      else if (e.key === 'Enter' && n) { e.preventDefault(); choose(stories[hi]) }
                    }}
                    aria-label="Search stories"
                  />
                  {tasks !== null && (
                    <ul className="addtask-results" role="listbox" id={listId} aria-label="Stories">
                      {canStory && (
                        <li><button type="button" className="addtask-result addtask-result--new" onClick={() => setUnder(NEW_STORY)}>+ New story (no parent)</button></li>
                      )}
                      {stories.slice(0, SHOW).map((t, i) => (
                        <li key={key(t)}>
                          <button
                            type="button"
                            id={`${listId}-${i}`}
                            role="option"
                            aria-selected={i === hi}
                            className={`addtask-result${i === hi ? ' is-hi' : ''}`}
                            onMouseEnter={() => setHi(i)}
                            onClick={() => choose(t)}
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
                  {search.total > SHOW && <small className="addtask-note">Showing {SHOW} of {search.total} — keep typing to narrow it down.</small>}
                </div>
              )}
              {!canStory && <small className="addtask-note">You can add a sub-task to an existing story. Adding stories needs the “Add user stories” right in this project.</small>}
              {parent && <small className="addtask-note">Goes into {parent.version ? `the v${parent.version} list` : 'the default list'}, with its story.</small>}
            </div>
          )}

          {slug && canStory && under === NEW_STORY && (
            <label className="addtask-field">
              <span>Task list</span>
              <select className="form-input" value={version} onChange={e => setVersion(e.target.value)}>
                {/* Blank = the root list, which writes to the latest version once there is one. */}
                {(!versions.length || !version) && <option value="">{versions.length ? 'Latest version' : 'Default list'}</option>}
                {versions.map(v => <option key={v} value={v}>v{v}{v === latestVersion ? ' (latest)' : ''}</option>)}
              </select>
            </label>
          )}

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
              epics={epics}
              showEpic={!parent}
              isSubtask={!!parent}
              isNew
            />
          )}

          {error && <div className="kanban-col-error" role="alert" ref={errorRef}>{error}</div>}
        </div>
      </div>
    </div>
  )
}
