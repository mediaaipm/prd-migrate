import { ChevronRight } from 'lucide-react'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { accessUrl } from '../../../lib/config-cache'
import { useRouter } from '../../../lib/router-compat'
import Nav from '../../../components/Nav'
import PageHeader from '../../../components/PageHeader'
import MoreMenu from '../../../components/MoreMenu'
import VersionSwitcher from '../../../components/VersionSwitcher'
import SubmitButton from '../../../components/SubmitButton'
import { apiFetch } from '../../../lib/api-fetch'
import { hideOldClosed, CLOSED_DAYS } from '../../../lib/task-closed-filter'
import { keepLoaded, PAGE } from '../../../lib/task-page'
import { enqueue, onSync } from '../../../lib/submit-queue'
import { useOptimistic } from '../../../lib/optimistic'
import { reshapesTree } from '../../../lib/task-reconcile'
import { hasChildren } from '../../../lib/task-cascade'
import { scopeUserToProject } from '../../../lib/scoped-user'
import { isLeadUser } from '../../../lib/roles'
import TaskTree from '../../../components/TaskTree'
import dynamic from 'next/dynamic'

// Board and calendar are loaded only when chosen: the list is the default view, and
// the board alone is the biggest component in the app.
const viewLoading = () => <div className="skeleton view-skeleton" aria-busy="true" />
const KanbanBoard = dynamic(() => import('../../../components/KanbanBoard'), { loading: viewLoading })
const CalendarView = dynamic(() => import('../../../components/CalendarView'), { loading: viewLoading })


const VIEW_MODES = [
  { id: 'list', label: 'List', title: 'List view' },
  { id: 'kanban', label: 'Board', title: 'Kanban board' },
  { id: 'calendar', label: 'Calendar', title: 'Calendar view (by due date)' },
]

const STATUS_COUNT_COLUMNS = [
  { status: 'backlog',     label: 'Backlog',     color: '#94a3b8' },
  { status: 'todo',        label: 'To Do',       color: '#3b82f6' },
  { status: 'in-progress', label: 'In Progress', color: '#f59e0b' },
  { status: 'need-rework', label: 'Rework',      color: '#ea580c' },
  { status: 'in-review',   label: 'QA Review',   color: '#8b5cf6' },
  { status: 'blocked',     label: 'Blocked',     color: '#dc2626' },
  { status: 'done',        label: 'Done',        color: '#16a34a' },
]

// Status counts per task. The Tasks page adds the server's counts for stories not
// loaded (`offPage`) to a live count of what is on screen, so a status change shows
// at once without a reload.
function countStatuses(tasks, into = {}) {
  for (const t of tasks) {
    if (t.archived) continue
    const s = t.status || 'todo'
    into[s] = (into[s] || 0) + 1
  }
  return into
}
function StatusCounts({ tasks, offPage }) {
  const counts = countStatuses(tasks, { ...offPage })
  return (
    <div className="status-count-row" role="list" aria-label="Tasks by status">
      {/* The hue is data; the wash, border and dark-mode ink lift live in CSS,
          which is the only place that can tell which theme is on. */}
      {/* Only statuses that hold work — a row of zeros is noise. */}
      {STATUS_COUNT_COLUMNS.filter(c => counts[c.status]).map(c => (
        <span key={c.status} role="listitem" className="status-count-chip" style={{ '--status-color': c.color }}
          title={`${counts[c.status]} task${counts[c.status] === 1 ? '' : 's'} in ${c.label} (stories and sub-tasks)`}>
          <span className="status-count-dot" aria-hidden="true" />
          {c.label}
          <span className="status-count-num">{counts[c.status] || 0}</span>
        </span>
      ))}
    </div>
  )
}

function subtractCounts(a, b) {
  const out = { ...a }
  for (const [k, n] of Object.entries(b)) out[k] = Math.max(0, (out[k] || 0) - n)
  return out
}

function TaskSkeleton() {
  return (
    <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      {[0, 1, 2, 3, 4].map(i => (
        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: i % 2 === 0 ? 0 : 20 }}>
          <span className="skeleton" style={{ width: 18, height: 18, borderRadius: '50%', flexShrink: 0 }} />
          <span className="skeleton" style={{ width: `${45 + (i * 11) % 35}%`, height: 13 }} />
          <span className="skeleton" style={{ width: 50, height: 18, borderRadius: 10, marginLeft: 'auto' }} />
        </div>
      ))}
    </div>
  )
}

export default function TasksPage({ currentUser }) {
  const router = useRouter()
  const { slug, version: queryVersion, task: focusTaskId } = router.query

  const [projectName, setProjectName] = useState('')
  const [access, setAccess] = useState(null)
  const [taskAcl, setTaskAcl] = useState(null)
  const [taskPrefix, setTaskPrefix] = useState('')
  useEffect(() => { prefixRef.current = taskPrefix }, [taskPrefix])
  const [taskSeqStart, setTaskSeqStart] = useState(1)
  const [showIdSettings, setShowIdSettings] = useState(false)
  const [idDraft, setIdDraft] = useState({ prefix: '', start: '1' })
  const [serverTasks, setServerTasks] = useState([])
  // Stories closed more than CLOSED_DAYS ago are left out by default (server-side,
  // ?closedDays=, lib/task-closed-filter.js); `hiddenClosed` is how many. "Show all"
  // loads everything for this visit.
  const [showAllClosed, setShowAllClosed] = useState(false)
  const [hiddenClosed, setHiddenClosed] = useState(0)
  const showAllRef = useRef(false)
  useEffect(() => { showAllRef.current = showAllClosed }, [showAllClosed])
  // Server paging (lib/task-page.js): the page holds N stories with their subtrees.
  // `filters` = the active view's search/filters/sort, reported by the view itself
  // (onFiltersChange) and applied on the server; the view keeps narrowing inside what
  // was loaded. `pageInfo` = totals, status counts, archived rows, due-date options.
  // null = a view switch is waiting for the new view to report its filters: loading
  // the default page in between was a wasted request (the calendar wants its month,
  // the board its own sort). A view that never reports still loads (fallback below).
  const [filters, setFilters] = useState({})
  const filtersKey = useMemo(() => new URLSearchParams(Object.entries(filters || {}).sort()).toString(), [filters])
  useEffect(() => {
    if (filters !== null) return
    const t = setTimeout(() => setFilters(f => (f === null ? {} : f)), 800)
    return () => clearTimeout(t)
  }, [filters])
  const [pageInfo, setPageInfo] = useState({ total: 0, nextCursor: null, counts: {}, archived: [], dueDates: [], undatedTotal: 0 })
  const [loadingMore, setLoadingMore] = useState(false)
  const [offPage, setOffPage] = useState({})
  const rootCount = useRef(0)
  // The ID prefix only matters to a search by key (ENG-12); read it, don't refetch on it.
  const prefixRef = useRef('')
  const onFiltersChange = useCallback(next => {
    // Only real narrowing counts — empty values and the defaults never refetch.
    const clean = {}
    for (const [k, v] of Object.entries(next || {})) {
      const val = Array.isArray(v) ? v.join(',') : v == null ? '' : String(v)
      if (val !== '') clean[k] = val
    }
    if (!clean.q) { delete clean.qperson; delete clean.qdesc }
    if (clean.sort === 'order') delete clean.sort
    setFilters(prev => {
      if (prev === null) return clean
      const a = JSON.stringify(Object.entries(prev).sort()), b = JSON.stringify(Object.entries(clean).sort())
      return a === b ? prev : clean
    })
  }, [])
  const [loading, setLoading] = useState(true)
  const [versions, setVersions] = useState([])
  // The page opens on the project's latest version; ?version= switches. The old
  // unversioned list is retired (lib/task-move-version.js), so it is only read for a
  // project that has no version at all.
  const [latestVersion, setLatestVersion] = useState(null)
  const [projectReady, setProjectReady] = useState(false)
  const version = queryVersion || latestVersion || null
  const [viewMode, setViewMode] = useState('list')
  const [showArchived, setShowArchived] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [importFormat, setImportFormat] = useState('csv')
  const [importFile, setImportFile] = useState(null)
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState('')
  const [importSuccess, setImportSuccess] = useState('')

  const apiBase = slug && (queryVersion || projectReady)
    ? version
      ? `/api/projects/${slug}/versions/${version}/tasks`
      : `/api/projects/${slug}/tasks`
    : null

  // Single choke point for the board, tree and calendar: every queued task mutation
  // for this apiBase is replayed on top of whatever the server last returned. A
  // refetch therefore cannot make a just-created card blink out of existence while
  // its POST is still in flight.
  const tasks = useOptimistic(serverTasks, { entity: 'task', scope: apiBase, cascade: true })

  // Refetches fire from several places at once (initial load, every queue sync, sprint
  // changes). Responses can land out of order, so an older one must never overwrite a
  // newer list — that is how a just-created task disappears again after saving.
  const loadSeq = useRef(0)

  // Latest server data, readable synchronously. The sync listener has to decide whether
  // a write reshaped the tree BEFORE it picks reconcile-or-refetch, which it cannot do
  // from inside a setState updater.
  const serverTasksRef = useRef([])
  useEffect(() => { serverTasksRef.current = serverTasks }, [serverTasks])

  // Returns the in-flight promise: onSync awaits it, so a synced write stays on the
  // optimistic overlay until the refreshed server data is actually in state.
  const loadTasks = useCallback((opts = {}) => {
    if (!apiBase) return Promise.resolve()
    // Skeleton only on initial load. Background refreshes (status change, drag,
    // reorder) keep the board mounted to avoid a whole-page flicker.
    if (!opts.background) setLoading(true)
    const seq = ++loadSeq.current
    // A refresh reloads every story already on screen, not just the first page.
    const params = new URLSearchParams(filtersKey)
    params.set('page', '1')
    params.set('limit', String(Math.max(PAGE, opts.keepCount ? rootCount.current : 0)))
    if (!showAllClosed) params.set('closedDays', String(CLOSED_DAYS))
    if (prefixRef.current) params.set('prefix', prefixRef.current)
    if (focusTaskId) params.set('include', focusTaskId)
    return apiFetch(`${apiBase}?${params}`)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (seq !== loadSeq.current) return // a newer fetch already answered
        // A failed GET means "unknown", not "empty" — keep what we have rather than
        // blanking the list.
        if (data && Array.isArray(data.tasks)) {
          setServerTasks(data.tasks)
          rootCount.current = data.tasks.filter(t => !t.parentId).length
          setHiddenClosed(showAllClosed ? 0 : data.hiddenClosed || 0)
          setPageInfo(data)
          setOffPage(subtractCounts(data.counts || {}, countStatuses(data.tasks)))
        }
        setLoading(false)
      })
      .catch(() => { if (seq === loadSeq.current) setLoading(false) })
  }, [apiBase, showAllClosed, filtersKey, focusTaskId])

  // Next page of stories, appended. A refresh after this reloads them all (keepCount).
  const loadMore = useCallback(() => {
    if (!apiBase || !pageInfo.nextCursor) return
    const params = new URLSearchParams(filtersKey)
    params.set('page', '1')
    params.set('limit', String(PAGE))
    params.set('cursor', pageInfo.nextCursor)
    if (!showAllClosed) params.set('closedDays', String(CLOSED_DAYS))
    if (prefixRef.current) params.set('prefix', prefixRef.current)
    const seq = loadSeq.current
    setLoadingMore(true)
    apiFetch(`${apiBase}?${params}`)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (seq !== loadSeq.current || !data || !Array.isArray(data.tasks)) return
        setServerTasks(prev => {
          const have = new Set(prev.map(t => t.id))
          const next = [...prev, ...data.tasks.filter(t => !have.has(t.id))]
          rootCount.current = next.filter(t => !t.parentId).length
          return next
        })
        setPageInfo(p => ({ ...p, nextCursor: data.nextCursor, total: data.total }))
        setOffPage(prev => subtractCounts(prev, countStatuses(data.tasks)))
      })
      .finally(() => setLoadingMore(false))
  }, [apiBase, pageInfo.nextCursor, filtersKey, showAllClosed])

  const refreshTasks = useCallback(() => loadTasks({ background: true, keepCount: true }), [loadTasks])

  // Fold in server-assigned fields (seq, number, order) once a queued write lands.
  // Moves (drag, ↑/↓) carry no optimistic descriptor — the server reindexes siblings and
  // renumbers, which is not replayable client-side — so match on the url too, otherwise a
  // move would only appear after a reload.
  //
  // Reconciling from the write's OWN response wherever it is sufficient, rather than
  // re-GETting the list. The list is ~500 KB at this project's size and it was coming
  // back down the wire on every status flip, drag and comment — the payload volume that
  // blew Fast Origin Transfer once already. The response already carries the answer:
  //
  //   PATCH  -> the full renumbered array (computeNumbers server-side) — a drop-in list
  //   POST   -> the created task, numbered; appending renumbers nothing
  //   PUT    -> the updated task, as long as the edit cannot reshape the tree
  //
  // Deletes cascade to children and renumber the siblings left behind, and a structural
  // PUT reparents or renumbers — neither is reconstructable from the response, so those
  // still refetch.
  useEffect(() => onSync((item, response) => {
    if (!apiBase) return
    const scoped = item.optimistic
      ? item.optimistic.entity === 'task' && item.optimistic.scope === apiBase
      : typeof item.url === 'string' && item.url.startsWith(apiBase)
    if (!scoped) return

    const method = String(item.method || '').toUpperCase()

    // Any GET issued before this write must not land on top of what we just applied.
    // loadTasks() already discards responses older than loadSeq; bump it so a reconcile
    // invalidates in-flight fetches the same way a refetch would.
    const settle = next => {
      loadSeq.current++
      setServerTasks(next)
      setLoading(false)
    }

    if (method === 'PATCH' && Array.isArray(response)) {
      // A reorder answers with the whole renumbered list — keep old closed stories
      // out of it, as the GET does, unless "Show all" is on.
      // Only the stories already loaded stay (the page is paged by story).
      const roots = new Set(serverTasksRef.current.filter(t => !t.parentId).map(t => t.id))
      settle(keepLoaded(showAllRef.current ? response : hideOldClosed(response).tasks, roots))
      return
    }
    if (method === 'POST' && response && response.id) {
      settle(prev => (prev.some(t => t.id === response.id) ? prev : [...prev, response]))
      return
    }
    if (method === 'PUT' && response && response.id) {
      const before = serverTasksRef.current.find(t => t.id === response.id)
      // Not on the loaded page (e.g. restoring an archived card): reload the page.
      if (!before) return refreshTasks()
      // A parent's status change may have moved its sub-tasks too (lib/task-cascade.js);
      // only the parent comes back, so the list is refetched.
      const cascaded = before && item.body && 'status' in item.body && item.body.status !== before.status
        && hasChildren(serverTasksRef.current, response.id)
      if (!cascaded && !reshapesTree(item.body, before)) {
        settle(prev => prev.map(t => (t.id === response.id ? { ...t, ...response } : t)))
        return
      }
    }

    // Returned so the queue holds the item until this refetch has landed.
    return refreshTasks()
  }), [apiBase, refreshTasks])

  function openIdSettings() {
    setIdDraft({ prefix: taskPrefix || '', start: String(taskSeqStart || 1) })
    setShowIdSettings(true)
  }
  function saveIdSettings() {
    if (!slug) return
    const prefix = (idDraft.prefix || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    const start = Math.max(1, parseInt(idDraft.start, 10) || 1)
    enqueue({
      url: `/api/projects/${slug}`,
      method: 'PUT',
      body: { taskPrefix: prefix, taskSeqStart: start },
      label: 'Save task ID settings',
    })
    setTaskPrefix(prefix)
    setTaskSeqStart(start)
    setShowIdSettings(false)
  }

  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(`/api/projects/${slug}?slim=1`)
      .then(r => r.ok ? r.json() : null)
      .then(p => {
        if (p) {
          setProjectName(p.name)
          setVersions(p.versions || [])
          setLatestVersion(p.latestVersion || null)
          setTaskAcl(p.taskAcl || null)
          setTaskPrefix(p.taskPrefix || '')
          setTaskSeqStart(p.taskSeqStart || 1)
        }
        setProjectReady(true)
      })
      .catch(() => setProjectReady(true))
  }, [router.isReady, slug])

  // This project's effective role policy (per-project overrides fold in here).
  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(accessUrl(slug))
      .then(r => r.ok ? r.json() : null)
      .then(a => setAccess(a))
      .catch(() => {})
  }, [router.isReady, slug])

  // The session user carries global-default perms; overlay this project's policy so
  // the board/list only offer what the server will accept here. Shared with the
  // sprints page, which scopes the same user for its sprint board.
  const scopedUser = useMemo(() => scopeUserToProject(currentUser, access), [currentUser, access])

  const firstLoad = useRef(true)
  useEffect(() => { firstLoad.current = true }, [apiBase])
  useEffect(() => {
    if (!router.isReady || !apiBase || filters === null) return
    // Skeleton only the first time per list; filter / sort / view changes refresh in
    // place so the view (and its filter drawer) stays mounted.
    loadTasks({ background: !firstLoad.current })
    firstLoad.current = false
  }, [router.isReady, loadTasks, filters === null])

  // A shared ?task= link points at a row in the tree, which only the list view renders.
  useEffect(() => { if (focusTaskId) setViewMode('list') }, [focusTaskId])
  // A link to a task that sits in the hidden old closed work: load everything.
  useEffect(() => {
    if (focusTaskId && !loading && hiddenClosed > 0 && !serverTasks.some(t => t.id === focusTaskId)) setShowAllClosed(true)
  }, [focusTaskId, loading, hiddenClosed, serverTasks])
  // Another version list starts with old closed work hidden again.
  useEffect(() => { setShowAllClosed(false) }, [apiBase])

  // Export used to call a leftover setShowExportMenu() and threw before downloading.
  async function handleExport(format) {
    const params = new URLSearchParams({ format })
    if (version) params.set('version', version)
    const res = await apiFetch(`/api/projects/${slug}/export?${params}`)
    if (!res.ok) return
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = format === 'json' ? `${slug}-prd.json` : `${slug}-tasks${version ? `-v${version}` : ''}.csv`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  async function handleImport(e) {
    e.preventDefault()
    if (!importFile) return
    setImporting(true)
    setImportError('')
    setImportSuccess('')
    try {
      const content = await importFile.text()
      let body
      if (importFormat === 'csv') {
        body = { format: 'csv', content }
      } else {
        try { body = { format: 'json', data: JSON.parse(content) } }
        catch { setImportError('Invalid JSON file'); setImporting(false); return }
      }
      const params = new URLSearchParams()
      if (version) params.set('version', version)
      const res = await apiFetch(`/api/projects/${slug}/import?${params}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setImportError(err.error || 'Import failed')
      } else {
        const result = await res.json()
        const notes = []
        if (result.movedToTodo) notes.push(`${result.movedToTodo} unestimated stor${result.movedToTodo === 1 ? 'y' : 'ies'} put in To Do — add story points to move ${result.movedToTodo === 1 ? 'it' : 'them'} on`)
        if (result.heldFromReview) notes.push(`${result.heldFromReview} stor${result.heldFromReview === 1 ? 'y' : 'ies'} with open sub-tasks put in In Progress instead of QA Review`)
        if (result.withoutHours) notes.push(`${result.withoutHours} started sub-task${result.withoutHours === 1 ? '' : 's'} without hours put back to Not started — add hours to move ${result.withoutHours === 1 ? 'it' : 'them'} on`)
        if (result.droppedAssignees?.length) notes.push(`not in the task manager, left unassigned: ${result.droppedAssignees.join(', ')}`)
        setImportSuccess(`Imported ${result.created} task${result.created !== 1 ? 's' : ''}${notes.length ? ` — ${notes.join('; ')}` : ' successfully'}`)
        setImportFile(null)
        loadTasks()
      }
    } finally {
      setImporting(false)
    }
  }

  const archivedTasks = pageInfo.archived || []

  function restoreTask(id) {
    const patch = { archived: false, archivedAt: null }
    enqueue({
      url: `${apiBase}/${id}`,
      method: 'PUT',
      body: patch,
      label: 'Restore card',
      optimistic: { entity: 'task', op: 'update', scope: apiBase, id, patch },
    })
  }

  function permaDeleteTask(id) {
    if (!confirm('Permanently delete this card and its sub-tasks? This cannot be undone.')) return
    enqueue({
      url: `${apiBase}/${id}`,
      method: 'DELETE',
      label: 'Delete card',
      optimistic: { entity: 'task', op: 'delete', scope: apiBase, id },
    })
  }

  const contextLabel = version ? `v${version} Tasks` : 'Project Tasks'

  if (!router.isReady) {
    return (
      <><Nav projectName={projectName} />
        <main className="page page--full">
          <div className="page-header">
            <span className="skeleton" style={{ width: 240, height: 12, marginBottom: 10 }} />
            <span className="skeleton" style={{ width: 180, height: 26 }} />
          </div>
          <div style={{ display: 'flex', gap: 4, marginTop: 20 }}>
            {[0, 1, 2].map(i => <span key={i} className="skeleton" style={{ width: 80, height: 34, borderRadius: '6px 6px 0 0' }} />)}
          </div>
          <div className="section-card" style={{ marginTop: 16 }}>
            <div className="section-card-header"><span className="skeleton" style={{ width: 100, height: 13 }} /></div>
            <TaskSkeleton />
          </div>
        </main>
      </>
    )
  }

  return (
    <>
      <Nav projectName={projectName} />
      <main className="page page--full">
        <PageHeader
          title="Tasks"
          subtitle={null}
          actions={<>
            <div className="kanban-view-toggle" role="group" aria-label="View">
              {VIEW_MODES.map(m => (
                <button
                  key={m.id}
                  type="button"
                  className={`kanban-view-btn${viewMode === m.id ? ' active' : ''}`}
                  aria-pressed={viewMode === m.id}
                  onClick={() => { if (viewMode !== m.id) { setFilters(null); setViewMode(m.id) } }}
                  title={m.title}
                >{m.label}</button>
              ))}
            </div>
            <MoreMenu
              label="More task actions"
              items={[
                { label: 'Export as JSON', onClick: () => handleExport('json') },
                { label: 'Export as CSV', onClick: () => handleExport('csv') },
                // Import builds trees from the root down, so it creates main tasks —
                // admin and superadmin only. See lib/task-nesting.js.
                { label: 'Import tasks…', hidden: !isLeadUser(currentUser), onClick: () => { setShowImport(true); setImportError(''); setImportSuccess(''); setImportFile(null) } },
                { label: 'Task ID settings…', hidden: !(currentUser?.isAdmin && slug), onClick: openIdSettings },
              ]}
            />
          </>}
        />

        {/* Version switcher (left) + status counts (right). One list per version; the
            latest is the default (`?version=` picks another). */}
        <div className="task-context-bar">
          {versions.length > 0 && (
            <VersionSwitcher
              versions={versions}
              value={version || ''}
              latest={latestVersion}
              onChange={v => router.push(v === latestVersion ? `/projects/${slug}/tasks` : `/projects/${slug}/tasks?version=${encodeURIComponent(v)}`)}
            />
          )}
          <div className="task-context-tools">
            {!loading && <StatusCounts tasks={tasks} offPage={offPage} />}
            {!loading && hiddenClosed > 0 && (
              <button type="button" className="btn-ghost task-closed-toggle" onClick={() => setShowAllClosed(true)}
                title={`Stories closed more than ${CLOSED_DAYS} days ago are not loaded`}>
                + {hiddenClosed} older closed {hiddenClosed === 1 ? 'story' : 'stories'} · Show all
              </button>
            )}
            {!loading && showAllClosed && (
              <button type="button" className="btn-ghost task-closed-toggle" onClick={() => setShowAllClosed(false)}>
                Hide stories closed over {CLOSED_DAYS} days ago
              </button>
            )}
          </div>
        </div>

        <div className="section-card" style={{ marginTop: 0 }}>
          {loading ? <TaskSkeleton /> : viewMode === 'kanban' ? (
            <KanbanBoard key={apiBase} tasks={tasks} onFiltersChange={onFiltersChange} dueDateOptions={pageInfo.dueDates} apiBase={apiBase} slug={slug} currentUser={scopedUser} taskAcl={taskAcl} onAclChange={setTaskAcl} taskPrefix={taskPrefix} onPrefixChange={setTaskPrefix} taskSeqStart={taskSeqStart} onSeqStartChange={setTaskSeqStart} focusTaskId={focusTaskId} onColumnTasksMoved={refreshTasks} onRefresh={refreshTasks} />
          ) : viewMode === 'calendar' ? (
            <CalendarView tasks={tasks} onFiltersChange={onFiltersChange} undatedTotal={pageInfo.undatedTotal} apiBase={apiBase} slug={slug} version={version || null} taskPrefix={taskPrefix} onRefresh={refreshTasks} currentUser={scopedUser} />
          ) : (
            <TaskTree tasks={tasks} onFiltersChange={onFiltersChange} dueDateOptions={pageInfo.dueDates} apiBase={apiBase} slug={slug} onRefresh={refreshTasks} currentUser={scopedUser} taskAcl={taskAcl} taskPrefix={taskPrefix} focusTaskId={focusTaskId} version={version || null} versions={versions} />
          )}
        </div>

        {!loading && viewMode !== 'calendar' && pageInfo.nextCursor && (
          <div className="task-load-more">
            <button type="button" className="btn-ghost" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : `Show ${Math.min(PAGE, pageInfo.total - rootCount.current)} more stories`}
            </button>
            <span className="muted">{rootCount.current} of {pageInfo.total} stories loaded</span>
          </div>
        )}

        {archivedTasks.length > 0 && (
          <div className="section-card" style={{ marginTop: 12 }}>
            <div className="section-card-header">
              <button
                type="button"
                className="archived-toggle"
                onClick={() => setShowArchived(v => !v)}
                aria-expanded={showArchived}
              >
                <ChevronRight className={`chev${showArchived ? ' is-open' : ''}`} aria-hidden="true" /> Archived ({archivedTasks.length})
              </button>
            </div>
            {showArchived && (
              <div className="archived-list">
                {archivedTasks.map(t => (
                  <div key={t.id} className="archived-row">
                    {t.number && <span className="task-number archived-number">{t.number}</span>}
                    <span className="archived-title">{t.title}</span>
                    <button type="button" className="btn-ghost archived-btn" onClick={() => restoreTask(t.id)} aria-label={`Restore ${t.title}`}>Restore</button>
                    {currentUser?.isAdmin && (
                      <button type="button" className="btn-ghost archived-btn archived-btn--danger" onClick={() => permaDeleteTask(t.id)} aria-label={`Delete ${t.title} permanently`}>Delete</button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {showIdSettings && (
          <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowIdSettings(false) }}>
            <div className="kanban-modal kanban-modal--narrow" role="dialog" aria-modal="true" aria-labelledby="task-id-settings-title"
              onKeyDown={e => { if (e.key === 'Escape') setShowIdSettings(false) }}>
              <div className="kanban-modal-header">
                <span id="task-id-settings-title">Task IDs</span>
                <button type="button" className="kanban-modal-close" onClick={() => setShowIdSettings(false)} aria-label="Close">✕</button>
              </div>
              <div className="task-form">
                <label className="task-assignees-label id-settings-label" htmlFor="task-id-prefix">Task ID prefix</label>
                <input
                  id="task-id-prefix"
                  className="form-input id-settings-prefix"
                  placeholder="e.g. ENG, MED, CON, WAR"
                  value={idDraft.prefix}
                  maxLength={8}
                  autoFocus
                  onChange={e => setIdDraft(d => ({ ...d, prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))}
                  onKeyDown={e => { if (e.key === 'Enter') saveIdSettings() }}
                />
                <label className="task-assignees-label id-settings-label id-settings-label--gap" htmlFor="task-id-start">Start number</label>
                <input
                  id="task-id-start"
                  className="form-input"
                  type="number"
                  min={1}
                  placeholder="1"
                  value={idDraft.start}
                  onChange={e => setIdDraft(d => ({ ...d, start: e.target.value.replace(/[^0-9]/g, '') }))}
                  onKeyDown={e => { if (e.key === 'Enter') saveIdSettings() }}
                />
                <p className="id-settings-hint">
                  Tasks show <strong>{(idDraft.prefix || 'ENG')}-{idDraft.start || '1'}</strong>. New ids count up from the largest existing one, never below the start. Existing ids never change. Leave prefix blank to hide ids.
                </p>
                <div className="sprint-modal-actions id-settings-actions">
                  <button type="button" className="btn-ghost" onClick={() => setShowIdSettings(false)}>Cancel</button>
                  <SubmitButton className="btn-primary" onClick={saveIdSettings}>Save</SubmitButton>
                </div>
              </div>
            </div>
          </div>
        )}

        {showImport && (
          <div className="kanban-modal-overlay" onClick={e => { if (e.target === e.currentTarget && !importing) setShowImport(false) }}>
            <div className="kanban-modal" role="dialog" aria-modal="true" aria-labelledby="import-tasks-title"
              onKeyDown={e => { if (e.key === 'Escape' && !importing) setShowImport(false) }}>
              <div className="kanban-modal-header">
                <span id="import-tasks-title">Import tasks{version ? ` into v${version}` : ''}</span>
                <button type="button" className="kanban-modal-close" onClick={() => setShowImport(false)} disabled={importing} aria-label="Close">✕</button>
              </div>
              <form onSubmit={handleImport} className="task-form import-form">
                <fieldset className="import-field">
                  <legend className="import-label">Format</legend>
                  <div className="import-radios">
                    <label className="import-radio">
                      <input type="radio" name="import-format" value="csv" checked={importFormat === 'csv'} onChange={() => setImportFormat('csv')} autoFocus={importFormat === 'csv'} />
                      CSV
                    </label>
                    <label className="import-radio">
                      <input type="radio" name="import-format" value="json" checked={importFormat === 'json'} onChange={() => setImportFormat('json')} autoFocus={importFormat === 'json'} />
                      JSON
                    </label>
                  </div>
                </fieldset>
                <div className="import-field">
                  <label className="import-label" htmlFor="import-file">File</label>
                  <input
                    id="import-file"
                    className="import-file"
                    type="file"
                    accept={importFormat === 'csv' ? '.csv,text/csv' : '.json,application/json'}
                    onChange={e => { setImportFile(e.target.files?.[0] || null); setImportError(''); setImportSuccess('') }}
                  />
                </div>
                {importFormat === 'csv' && (
                  <p className="task-form-hint import-hint">
                    Required header: <code>title</code>. Optional: <code>status</code>, <code>priority</code>, <code>points</code>, <code>team</code>, <code>assignees</code> (semicolon-separated), <code>startDate</code>, <code>dueDate</code>, <code>description</code>
                  </p>
                )}
                {importFormat === 'json' && (
                  <p className="task-form-hint import-hint">
                    Accepts the JSON export format or a plain array of task objects.
                  </p>
                )}
                {importError && <p className="import-msg import-msg--error" role="alert">{importError}</p>}
                {importSuccess && <p className="import-msg import-msg--ok" role="status">{importSuccess}</p>}
                <div className="sprint-modal-actions">
                  <button type="button" onClick={() => setShowImport(false)} className="btn-ghost" disabled={importing}>
                    {importSuccess ? 'Close' : 'Cancel'}
                  </button>
                  <button type="submit" className="btn-primary" disabled={!importFile || importing}>
                    {importing ? 'Importing…' : 'Import'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </main>
    </>
  )
}
