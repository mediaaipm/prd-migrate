# CLAUDE.md — PRD Manager

## Communication

Caveman mode always on. Short. No fluff. Bullets over paragraphs. No pleasantries.

Bad: "I investigated and identified the root cause."
Good: "Bug in auth middleware. Fix:"

Skip summary at end of response. User reads diff.

---

## Project: PRD Manager

Next.js 16 (App Router) + Upstash Redis. Product requirements & task management tool.

**Stack:**
- Frontend: Next.js, React, vanilla CSS (`styles/globals.css`) skinned to the shadcn/ui look, plus real shadcn components (Tailwind v4 + Radix) in `components/ui/`
- Backend: pages-style handlers in `server/api/`, served by generated App Router routes in `app/api/**/route.js` through `lib/route-adapter.js`
- Store: Upstash Redis via `lib/prd-store.js`
- Auth: HMAC-signed HttpOnly session cookie (`prd_session`). Roles (`lib/roles.js`): `superadmin` / `admin` / `manager` / `teamlead` / `designlead` / `dev` / `designer` / `qa` — stored on `user:{name}.role`; a missing role reads as `dev`. Passwords stored as scrypt hashes.

**Key entities:**
- **Project**: `{ slug, name, description, status, priority, members[], createdAt, latestVersion, pendingProposals }`
- **Task**: `{ id, title, status, priority, assignees[], parentId, dueDate, startDate, order, number }`
- **Version**: markdown content per semver tag
- **Proposal**: suggested changes to a version, status: `pending|promoted|rejected`
- **Sprint**: `name`, `goal`, `description` (≤4000, edited in `SprintFormModal` — Edit on Current / Plan / All sprints; MCP `update_sprint`), dates, `capacityPoints`; plans **stories** (`storyIds`; sub-tasks ride along, `taskIds` is the derived expansion), status `planned|active|completed`. One active per project; a story in ≤1 open sprint. Completing freezes the result (`frozen`, `summary`) and carries unfinished stories into the next sprint (`task.carryOver` += 1). Cadence (`sprint-config:{slug}`: weeks, start/end weekday, `autoRollover`, `autoStart`, `alwaysCreateNext`, `earlyComplete`, plus `hiddenStatuses` — sprint board columns left off, set in Sprints → ⚙ Settings (`CadenceModal`); view only, `SprintBoard` shows a hidden open-work column again while a sprint story sits in it; `SprintBoard` filters by Team (`TEAMS`) and person (Me / Unassigned) — a card stays when the story or any sprint sub-task under it matches, view only — hidden done/obsolete stay hidden — status pickers unaffected) is applied by `applyCadence()` on sprint GET and the daily `/api/cron/sprint-rollover`. Defaults: 2 weeks Mon→Fri; closes at the end of Friday, unfinished stories carried; next sprint always opened and starts itself Monday; manual "Complete sprint" only from the last day (enforced in `completeSprintLocked`, not just hidden)
- **Epic**: `{ id, name, description, color, status: planned|in-progress|done, owner, startDate, targetDate, order }` — groups stories across versions. Epic › story › sub-task
- **Group**: `{ id, name, description, permissions[], assignedProjects[]|null, members[] }` — a bundle of permissions + project visibility granted to every member (union, never subtractive). Superadmin-only.

**Access model (three layers, all enforced server-side):**
1. `role-policy` / `role-policy:{slug}` — the ceiling per role, per project (`/settings/roles`). Buckets `admin`, `manager`, `teamlead`, `designlead`, `user` (= Dev), `designer`, `qa` (design buckets added in `POLICY_VERSION` 5, derived from Dev / Team lead for stored policies); pick one with `ceilingFor(policy, role)` — never `role === 'admin' ? admin : user`
2. personal grant on `user:{name}` — `permissions`, `assignedProjects` (Admin → Users → Access)
3. groups the user belongs to — unioned into the personal grant
Effective = (personal ∪ groups, or the whole role policy when nothing is set) ∩ role-policy ceiling, **∪ per-project person grants** (`project-grants:{slug}` = `{ name: [perm] }`, `lib/project-grants.js`; additive, bypasses the ceiling for that person in that project only; edited in Settings → Roles with a project picked — `components/ProjectGrants.js`, API `server/api/admin/project-grants.js`, superadmin; applied in `hasPermission()` and the `/access` `effective` list; follows rename/delete).
Visibility perms (`project:view`, `version:view`, `proposal:view`, `task:view`, `sprint:view`, `dashboard:view`, `audit:view`) gate the GET routes; `assignedProjects` decides *which* projects.

---

## Key Files

| Path | Purpose |
|------|---------|
| `lib/prd-store.js` | All Redis CRUD — single source of truth |
| `lib/session.js` | Signed session cookie — **the only** source of request identity |
| `lib/session-live.js` | Re-checks the cookie against `user:{name}` once per API request (run by the route adapter): role read live from Redis, deleted accounts and password changes (`sessV`) revoke sessions, built-in admin tied to the env secret |
| `lib/password.js` | scrypt hash/verify (accepts legacy plaintext, flags for re-hash) |
| `lib/login-rate-limit.js` | Per-username + per-IP login throttle |
| `lib/api-fetch.js` | Client-side fetch wrapper (session rides on the cookie) |
| `lib/require-permission.js` | `requirePermission(perm, slug)`, `requireProjectAccess`, `visibleProjects` |
| `lib/require-superadmin.js` | Super-admin gate |
| `lib/roles.js` | Role list, labels, `ceilingFor()`, `isLeadUser()` (superadmin/admin/manager/teamlead: add stories, skip the status blocklist) |
| `lib/qa-store.js` | QA review: queue, verdict (pass → Done, rework → `need-rework` + current sprint), Rework column, QA notifications |
| `views/projects/[slug]/qa.js` | QA board — Waiting / Sent back / Dev passed / Passed; search, person filter and *Sort by* (`SORTS`/`sortItems()`, `?sort=`, kept across tabs; "oldest/newest" = the moment each tab is about, `whenOf()`); verdict API `server/api/projects/[slug]/qa.js`. 50 cards per page. "Open card" = in-page `QaCardModal` (full task via task GET, `subtaskList` from the queue, acceptance ticks via task PUT, verdict buttons in its footer) — never navigate away |
| `lib/permissions.js` | Permission catalogue + labels + role defaults (`PERMS_VERSION`) |
| `lib/role-policy.js` | Per-role, per-project ceiling (`role-policy`, `role-policy:{slug}`) |
| `lib/user-access.js` | Merged personal + group grant for one account (the resolver) |
| `lib/group-store.js` | Group CRUD + membership (`groups`, `group:{id}`, `user-groups:{name}`) |
| `lib/sprint-store.js` | Sprint lifecycle: plan/start/complete, carry-over, cadence, legacy migration, `sprintTasks()` (frozen view for metrics) |
| `lib/sprints.js` | Client: `useSprints`, sprint actions, progress helpers |
| `views/projects/[slug]/sprints.js` | Sprints area — tabs: Current / Plan / All sprints / Metrics |
| `lib/task-move-version.js` | *Move to version…* (list view story ⋯, `components/MoveVersionModal.js`; API `POST server/api/projects/[slug]/move-story.js`; MCP `move_story_version`): story + subtree from one version list to another, both lists locked in key order, destination saved first; `taskatt:` and `taskhistory:` keys copied then old ones deleted. Ids/`seq` unchanged so sprints/epics/QA follow. `task:update` + lead only. **No unversioned list**: once a project has a version, the root task list routes read/write the latest version (`defaultVersion()`), and `foldRootList()` (project GET + root task-list route) moves anything left in `__root` into the latest version as-is (not archived), root single-task routes find the task's list (`resolveTaskVersion()`). Tasks page: one *All tasks* tab = `latestVersion`, a *Version* dropdown (`?version=`) switches list. A project with no version still uses `__root` |
| `lib/epic-store.js` | Epic CRUD + cross-version progress roll-up + `epicLinkError()` guard |
| `lib/epics.js` | Client: `useEpics`, `setStoryEpics` / `addStoryEpic` / `removeStoryEpic` |
| `lib/epic-ids.js` | A story's epics (shared client/server): `epicIdsOf(t)` reads `epicIds` or the legacy single `epicId`; `requestedEpicIds(body)` for writes. UI: `components/EpicPicker.js` (forms, chips) and `components/EpicMenu.js` (Backlog rows, dropdown) |
| `views/projects/[slug]/epics.js` | Epics page — cards, progress, link/unlink stories |
| `views/projects/[slug]/dashboard.js` | Insights — hero progress, stat tiles, burndown, pipeline, sprint history, QA, workload, epics. *People* card (`PeopleCard`): per-person work done + efficiency in this project, `?days=7|30|90` (API `people` block, `lib/person-stats.js` with `blank(weeks, days)`), rows limited by `canViewPerson()`; table = shared `components/MemberPerformance.js` (also Teams → Member performance); names link to the person's page with `?project=&days=` (`PersonLink` `query` prop). Data from `server/api/projects/[slug]/dashboard.js`; charts are hand-drawn SVG in `components/InsightsCharts.js` using the `--chart-*` tokens (blue/orange pair validated for CVD, both themes) |
| `views/projects/[slug]/backlog.js` | Backlog — stories in `backlog` status, grouped by epic |
| `components/PermissionGrid.js` | Shared permission chips + project picker |
| `components/GroupsTab.js` | Admin → Groups: create/edit groups, add members |
| `components/UserAccessEditor.js` | Admin → Users → Access: per-user perms, projects, groups |
| `server/api/projects/` | API handlers (`handler(req, res)`): projects, versions, tasks, proposals, sprints, epics |
| `app/api/**/route.js` | **Generated** by `scripts/gen-app-routes.js` — never edit; edit `server/api` and re-run |
| `lib/route-adapter.js` | Runs a pages-style handler as an App Router route (body parsing, query, ETag/304, cookies) |
| `app/**/page.js` | Thin client wrappers: render a `views/` component with `useCurrentUser()` |
| `components/AppShell.js` | Login gate, current-user context, SyncStatus (was `_app.js`) |
| `lib/router-compat.js` | Pages-style `useRouter()` on `next/navigation` — views import this, never `next/router` |
| `views/index.js` | Project list |
| `views/my-tasks.js` | My tasks (`/my-tasks`) — tasks assigned to the signed-in account across visible projects, grouped by due date; tabs by phase (`phaseOf()`: In progress = default, To do, In review, Done = last 30 days, All open; `?tab=`). *List / Board* switch (`?layout=board`, `components/MyTasksBoard.js`, `next/dynamic`): four phase columns, drop = the phase's base status (`todo`/`in-progress`/`in-review`/`done`) via the task PUT route, targets filtered by `statusBlockedFor`, refusal reverts with the server's error. My team view opens with `TeamProgress` (per-person phase counts, Done 7d/30d, row = person filter, *Copy update* = plain-text update). API `server/api/my-tasks.js` (per-project `project:view` + `task:view`; ETag'd via `sendJsonCached`). Perf rules: sync reloads debounced (400 ms), search via `useDeferredValue`, `Row` is `memo`, per-person grouping in one pass (`groupByAssignee`), groups render 50 rows then *Show more* (`PAGE`). Tab / Mine↔My team switches go through `window.history.pushState` (App Router syncs `useSearchParams`), never `router.push` — that re-fetched the page (RSC) per click and a slow/failed fetch left the tab dead. Mine ↔ My team: only the newest request may set data (`seq` ref) and a reply for the other view is never shown; the project/person filters apply only when the current view offers them and the project pick resets per view — a filter hidden behind a missing dropdown once emptied Mine |
| `lib/team.js` | Teams: `user:{name}.lead` = the person's team lead. Ladder Dev/QA/Designer → Team lead or Design lead → Manager (Manager → Manager ok) via `canLead()` in `lib/roles.js` (shared with the Admin picker); no loops — `leadError()`. Role change / becoming admin clears links that no longer fit (`brokenLinks()`). `getTeam()` = direct + indirect reports; for a Manager, every team (`allTeams()`). Set via `PUT /api/assignees/{name} { lead }` (`assignee:manage`); delete/rename cascade. My tasks `?view=team` shows the team's tasks, limited to the caller's own visible projects |
| `components/AddTaskModal.js` | *+ Add task* on My tasks: project → story to add under (search-as-you-type over the picker list across every version, `?allVersions=1&fields=picker` — picker rows carry `seq` for the ENG-123 ID, `&roots=1` = stories only; every query word must match ID / tree number / title / version; the sub-task POSTs to that story's list) or, when not `isNestingCapped`, a new story + task list → `TaskForm` (assigned to the creator; team optional). Server rules unchanged (task:create, `MIN_ADMIN_DEPTH`) |
| `components/TaskPeekModal.js` | The full task card, opened **in place** — every task list outside the board/sprint board (My tasks, people pages, Insights, Backlog, Epics, Sprints → Plan, and the Tasks **list** view: title click / Open details) opens it instead of navigating. Shows every field (version, sprint, labels, epics, category, assigned by, created/updated, carry-over, user story, acceptance, checklist, sub-tasks, attachments, all comments, Activity = `TaskHistoryModal`); *Edit* (project-scoped `task:update` via `accessUrl`) swaps in `TaskForm`; *Sprint* (stories, `project:update`) = `components/SprintSelect.js` on `useSprintIndex()` (`lib/sprints.js`, `GET /sprint?slim=1` — no task expansion); comments post via the task PUT. `useTaskPeek(onChanged)` → `[peek, openTask]`; render `{peek}`, wrap in `PeekContext.Provider value={openTask}` for deep rows (`usePeekOpen()`), and put `onClick={peekClick(openTask, { slug, version, id })}` on the task `<Link>` (Cmd/Ctrl-click still opens the task page). One read per card: the task GET with `?family=1` (slim ancestors + children, `lib/task-family.js`) — never fetch a whole task list for a card. Status + acceptance ticks write through the task PUT routes; story crumb / sub-task rows navigate inside the modal. A new task list must use it |
| `views/teams.js` | Teams (`/teams`, Nav link for manager/teamlead/admin) — team details, insights, Team performance + sortable Member performance table. API `server/api/teams.js`: manager/admin/superadmin = every team (`seesAllTeams()` in `lib/team.js`, also used by My team), others = teams they lead (and leads under them); team = lead + direct reports; stats only from the caller's visible projects; team totals dedupe shared tasks. Throughput chart `WeeklyBars` in `components/InsightsCharts.js` |
| `views/people/[name].js` | Performance page (`/people/{name}`, `?project=` `?days=7|30|90` — window for every "30d" number, API same params; `projects` = every pickable project, not just the picked one): open/overdue, done 30d, on-time rate, 12-week throughput, QA first pass, sent back, cycle time, carry-over, by project, open/done lists. API `server/api/people/[name].js` (who: `canViewPerson()` in `lib/team.js` — self; leads their tree; manager/admin everyone; stats only from the caller's visible projects). Stats shared with Teams in `lib/person-stats.js`. **Every rendered person name/avatar goes through `components/PersonLink.js`** (link when `canOpenProfile()` allows, plain text otherwise; never inside another `<a>`) |
| `lib/task-search.js` | **All task search/filtering runs on the server** — `searchTasks(slug, user, filters)`: q, status, open, phase, kind, assignee (role default: Dev/Designer/QA own, leads/managers self + `getTeam()`, admins everyone; "all"/"me"/name override), parent, epic, version, ids, ref, sort, limit (≤200) + cursor → `{ scope, total, othersMatching?, items (lean rows), nextCursor }`. Route `GET /api/projects/{slug}/task-search` (`task:view`). MCP `search_tasks` / `resolve()` / `list_sprints` call it — never fetch a whole list to filter in a tool or the browser. `/api/my-tasks` takes `tab`/`q`/`project`/`person`/`limit`/`cursor` and returns one page (MCP); `?mode=page` is what the My tasks page uses — tab / q / project / person / lead / `today` filtered on the server, plus counts, alerts and the Team progress `summary` (no params = the old full shape). Pages search through `useTaskSearch()` (`lib/use-task-search.js`, debounced, newest-reply-wins, Load more): Backlog, Sprint planner, Epics link picker, Add task picker (`qmode=phrase` = phrase in number + title, as those pages always matched). QA board: `/qa?tab=` + q / person / sort / cursor → one page + counts + people (`lib/qa-filter.js`). The Sprints page loads the board's full list only on the Current tab. Phases shared in `lib/task-phase.js` |
| `server/mcp/tools.js` | MCP tools (day-to-day scope: reads + task create/edit/status/comment/acceptance, QA verdict, epic create/edit + story link, sprint planning; no deletes/admin). Each tool calls the app's own handlers via `runHandler` — never re-implement a permission check there. A new day-to-day API should get a tool. `search_tasks` default scope by role (`defaultScope()` in `lib/task-search.js`): Dev / Designer / QA = own tasks, Team lead / Design lead / Manager = self + `getTeam()` (a Manager's = every team), Admin / Super admin = everyone; `assignee` "all" / "me" / a name overrides; a `parent` story's sub-tasks are everyone's; `othersMatching` reports what the default hid. Endpoint `server/api/mcp.js` (JSON-RPC, stateless, JSON responses) |
| `views/settings/tokens.js` | API tokens page (account menu → API tokens (MCP)): connected apps + tokens (create/revoke), connector sign-in steps, token setup snippets for Claude Code / Cursor / Claude Desktop |
| `lib/oauth.js` | MCP OAuth 2.1: metadata, client registration, consent checks, codes (PKCE). Endpoints `server/api/oauth/{register,token,authorize,server-metadata,protected-resource}.js`; consent page `views/oauth/authorize.js` (framing denied in `next.config.js`). Set `APP_URL` in prod if the host header is not the public origin |
| `views/guide.js` | `/guide` — how to use the tool, linked from the top bar. Describes real behaviour (cadence defaults, sub-task rules, who can add what, roles table): **update it in the same change** when any of those rules change |
| `views/projects/[slug]/tasks.js` | Task list + kanban toggle |
| `components/KanbanBoard.js` | Kanban — columns are global per project, superadmin-only edit. Deleting a column asks where its tasks go: PUT `/columns` with `moveTo: { status: target }` runs `remapStatus()` (`lib/task-store.js`: every version, archived too; sub-tasks via `subtaskStatus()`) before the column is dropped — a column still holding work is otherwise refused (409) |
| `lib/kanban-columns.js` | Column layout: server is truth (`columns:{slug}`), localStorage is a first-paint cache |
| `lib/categories.js` | Task categories (`categories:{slug}`) — the second grouping axis; same server-is-truth pattern as columns |
| `components/CategoryManager.js` | Categories modal — superadmin edits, everyone reads |
| `lib/task-acceptance.js` | Acceptance criteria on a story — sanitize/stamp + the author-vs-tick guard |
| `components/TaskTree.js` | Tree list view with inline edit |
| `components/Nav.js` | Global top bar (Projects, My tasks, Teams for managers/team leads; right: theme picker, notifications, Guide button, user menu with Admin/Access control/Sign out) + the **project bar** (breadcrumb + tabs: Tasks, Backlog, Sprints, Epics, Project Version, Insights). Pages pass `projectName` |
| `components/PageHeader.js` | Every page's header: title, one-line subtitle, page actions. No navigation links here |
| `components/MoreMenu.js` | `⋯` menu for secondary actions (`[{ label, onClick, danger, hidden }]`) |
| `lib/theme.js` | Themes — `localStorage['ss_theme']`, falls back to OS preference (`followSystem()` clears the choice). The list (id, mode, blurb, picker `swatch`) is `lib/theme-registry.js`; tokens per theme in `globals.css` `html[data-theme=…]`. Every theme passes WCAG AA for text, muted, accent, on-accent and tint chips — re-check when adding one |
| `app/layout.js` | Root layout; inline pre-paint script that stamps `<html data-theme>` (no white flash) |
| `styles/globals.css` | All app styles — no CSS modules. Ends with the **shadcn skin** block (restyles app classes) then the dark-mode exceptions |
| `styles/app.css` | CSS entry: layer order (theme, base=globals.css, utilities), Tailwind `@source` list, shadcn colour names mapped onto app tokens |
| `components/ui/` | shadcn components (JS): `button`, `dropdown-menu`. Add more with `npx shadcn@latest add <name>` (`components.json`), then convert to `.js` |
| `lib/utils.js` | `cn()` — shadcn class combiner |

---

## Code Conventions

- API routes: use `requirePermission` or `requireSuperAdmin` before mutations
- New endpoint: add a handler under `server/api/` (same path rules pages/api had), then `node scripts/gen-app-routes.js`. New page: component in `views/`, wrapper in `app/<route>/page.js` (copy an existing one)
- Client routing: import `useRouter` from `lib/router-compat`, never `next/router` (it does not exist in the App Router)
- Never read identity from a request header. `getSessionUser(req)` from `lib/session.js` is the only entry point. One exception, kept to one route: `/api/mcp` (`server/api/mcp.js`) accepts `Authorization: Bearer ptm_…` personal API tokens or OAuth access tokens (`lib/oauth.js`: discovery via `/.well-known/*` rewrites in `next.config.js` → `server/api/oauth/*`, dynamic client registration, consent page `views/oauth/authorize.js` (cookie: the person approves for their **own** account — a connector shared across a Claude Team org still acts as whoever clicked Connect), PKCE S256 codes single-use 5 min, access 1 h + single-use rotating refresh `oauth-refresh:{hash}` 30 days sliding; grants are `api-token` records with `clientId`, listed as *Connected app*, revoked like tokens, one per client per account) — never let a connector carry one person's token for others (`lib/api-tokens.js`: sha256-hashed in `api-token:{hash}` + `api-tokens:{name}`, expiry, killed by revoke / password change (`sessV`) / account delete or rename, 120 req/min; the built-in env admin's tokens live in `api-tokens-builtin` and are bound to `builtInFingerprint()`, so rotating its env credential kills them) and runs each tool's existing handler in-process via `runHandler()` in `lib/route-adapter.js` with that user — never accept a token on any other route. Tokens are managed at `/settings/tokens` — account menu → API tokens (MCP) (not in the top bar) (`components/McpTokens.js`, API `server/api/auth/tokens.js`, cookie only) — not on the profile page
- **MCP is superadmin-only**: `mcpAllowed(user)` (`lib/roles.js`: role superadmin) gates `/api/mcp` (checked every request — a demoted account's tokens stop at once), token creation (`server/api/auth/tokens.js` POST) and the OAuth consent (`server/api/oauth/authorize.js`); the Nav menu item and `/settings/tokens` hide for others. Listing/revoking own tokens stays open
- Never store a password without `hashPassword()`
- Client fetches: always use `apiFetch`, not raw `fetch`
- Redis keys: `project:{slug}`, `task:{slug}:{id}`, `version:{slug}:{ver}`, `sprint:{slug}:{id}` + `sprints:{slug}` (index) + `sprint-config:{slug}` (legacy `sprint:{slug}` array is a read-only backup), `group:{id}`, `user-groups:{name}`, `columns:{slug}`, `categories:{slug}`, `epic:{slug}:{id}`, `epics:{slug}` (index set)
- A **story** is a root-level task (`parentId === null`) — the lane on the swimlane board. There is no separate entity. `task.acceptance` (its acceptance criteria) and `task.userStory` (`{ role, goal, benefit }` — "As a… I want… so that…", `lib/user-story.js`, null on sub-tasks, absent until written) belong there; both are written in `TaskForm` (create + edit, sent only when changed) and the board card modal; sub-tasks are how a story gets built, not separate contracts
- `task.epicIds` (a story may be in **several** epics) lives on **stories only**. Always read it through `epicIdsOf()` (`lib/epic-ids.js`) — old stories still carry a single `epicId`, which `saveTasks()` folds into `epicIds` on the next save of that list; `saveTasks()` also empties it on any task with a parent; read a sub-task's epics through its story (walk `parentId` up to the root task). Writes send `epicIds` (the whole list; the task PUT/POST routes still accept a legacy `epicId` as a one-item list); any route that writes them must call `epicLinkError()` (checks every id). A story counts towards each of its epics' progress (`storiesByEpic`); deleting an epic removes only that id. Epic create/edit = `project:update`, delete = superadmin (unlinks stories, never deletes them)
- Sub-tasks have four statuses — Not started (`todo`) / In progress / Done / Obsolete (`lib/subtask-status.js`). **No In review on a sub-task** (QA reviews stories only; the QA board has no sub-task view; My tasks board refuses dropping a sub-task on In review); old sub-tasks still in `in-review` / QA columns count as In progress; `lib/subtask-review-migrate.js` (flag `subtask-review-migrated:{slug}`, project GET) moved them all to Done once. Only stories (root tasks) are cards and drag between board columns; sub-tasks are rows under their story (`components/SubtaskList.js`) with their own status picker. Status pickers go through `statusOptions(columns, task)`. Read-only displays (QA card, task card) go through `subtaskStatusDisplay(status, columns)` — the real status (column label for old ones), never `subtaskStatusLabel()`, which folds Blocked / etc. into "In progress". Server: `createTask` snaps a sub-task's status onto the three; `updateTask` rejects a *changed* status outside them (`TaskStatusError` → 400) but keeps an old column status echoed back unchanged
- **Done on a sub-task is open to anyone who may move it** (`subtaskDoneOpen()` in `lib/roles.js`): skips the role blocklist and the project's `taskAcl.assigneeStatuses` (unless `assigneeCanChangeStatus === false`). Server: both task PUT routes; client: the boards' allowed-checks take `(status, task)` and `statusOptions` passes the task to `hide`. Stories keep the blocklist
- A story moved to Done closes its open sub-tasks (`lib/task-cascade.js`, inside the same locked write, `task:update` holders only; clients mirror it with `statusOptimistic()`). Any other story move leaves sub-task statuses alone. Done sub-tasks are never reopened
- **Obsolete** (`lib/obsolete.js`): status `obsolete` = closed, not done. Every board gets the Obsolete column last via `withObsoleteColumn()` in `lib/kanban-columns.js` (never written to `columns:{slug}`). Out of every count/open list/stat/reminder/sprint scope & carry-over/epic progress/pickers: use `isRetired(t)` (archived or obsolete) wherever `t.archived` used to be the skip, and leave obsolete out of "x/y done" totals. Story → Obsolete: leads only (`storyObsoleteBarred()` in `lib/roles.js`, task PUT routes + pickers); cascades open sub-tasks (`lib/task-cascade.js`). Sub-task → Obsolete: anyone who may move it (`subtaskDoneOpen`). A new list/stat must skip it
- Story points are Fibonacci: 1, 2, 3, 5, 8, 13 — max 13 (`lib/story-points.js`; 21 dropped 2026-12-08; `lib/points-cap-migrate.js` (flag `points-capped:{slug}`, project GET) set every estimate above 13 to 13 once), blank = unestimated. Pick with `components/PointsSelect`. `createTask` snaps onto the scale; `updateTask` rejects a *changed* off-scale value (`TaskPointsError` → 400) but keeps an old estimate echoed back unchanged
- Adding a **story** (root task) is the **`story:create`** permission ("Add user stories") — configurable per role per project (`/settings/roles`), per person and per group like any right; defaults: QA, team lead, manager, admin (`DEFAULT_ROLE_POLICY`; `POLICY_VERSION` 6 / `PERMS_VERSION` 4 add it to stored policies / personal lists so nothing changed on upgrade). Without it an account adds **children only**: `MIN_ADMIN_DEPTH = 1` via async `isNestingCapped(req, slug)` in `lib/task-nesting.js` (server, every create/reparent route), mirrored by `isNestingCapped(user)` / `canAddUnder()` in `lib/client-permissions.js` on the **project-scoped** user. Bulk import and Move to version stay `isLeadUser`. Every role holds `task:create` (sub-tasks) by default (`DEFAULT_ROLE_POLICY.user`; `POLICY_VERSION` 3 adds it to stored policies once — a superadmin can remove it and it stays removed)
- A story created without an explicit status starts in `backlog` (task POST routes); planning it into a sprint moves it to `todo`
- Sprint writes need `project:update`; deleting a completed sprint needs superadmin. Metrics for a closed sprint must go through `sprintTasks()`, never live task status
- Acceptance criteria have a split write rule: authoring needs `task:update`, ticking needs only card access. Enforced by `acceptanceStructureIntact()` in the task PUT routes — never by hiding the button. A new route accepting task objects must apply the same guard
- **Team** = `task.labelIds` (field name kept for compatibility; every UI string says *Team*). A **fixed** set for every project — `lib/task-teams.js` `TEAMS`: `frontend`, `backend`, `mobile`, `design`, `qa`; no label editor, `/labels` is read-only (POST/PUT/DELETE 405). `createTask`/`updateTask` keep only valid ids (`teamIdsOf`). Optional on every task (no team required on create or import). Old per-project labels were converted once per project by `lib/team-migrate.js` (`teams-migrated:{slug}`, run on project GET: Web → Frontend, UI/UX → Design, others dropped; `labels:{slug}` left in redis). MCP: `teams` param (ids or names) on create/update_task (replaces the list), `tag_team` adds/removes one, `teams` in get_project/get_task/search rows
- `task.category` holds a category **id**, never a name. Read it through `effectiveCategory()` so ancestor inheritance applies — reading the raw field misses every sub-task that inherits
- Never read `user:{name}.permissions` directly — go through `getUserAccess()` so groups and the legacy-permission upgrade are applied
- New permissions must be added to `ALL_PERMISSIONS` **and** `PERMISSION_GROUPS`, and `PERMS_VERSION`/`POLICY_VERSION` bumped if omitting them from a stored list would revoke access
- Tasks are flat in Redis; `buildTree()` in TaskTree constructs hierarchy client-side
- Near-static GETs are browser-cached 60s (`sendJsonConfig` in `lib/etag.js`): columns, categories, labels, `/api/assignees`, `/access`. Readers build the URL with `withRev()` / `assigneesUrl()` / `accessUrl()` from `lib/config-cache.js`; a writer bumps the rev so its own next read misses. `/access` URLs carry the username — never cache a per-user response under a shared URL
- Need only the project record (name, prefix, taskAcl)? `getProjectMeta()`, not `getProject()` — the latter loads every version's markdown and all proposals
- Don't audit reads (`logAudit` on GET): the log is capped at 2000 and page views pushed real changes out
- Heavy, non-default views load via `next/dynamic` (board, calendar, sprint metrics) — keep it that way for new big tabs
- Task-list storage (`lib/task-store.js`) has two formats. **Old**: one JSON string `tasks:{slug}:{ver}`, cached per instance against `tasksrev:{listKey}`. **Per task** (converted): hash `tasksh:` (id → task JSON) + `tasksids:` (order) + `tasksseq:` (save counter; its presence = converted) + `taskschg:` (zset id → counter of last change). A save diffs against the copy loaded under the lock (its counter is recorded on the lock by `readTaskLists`; a list that moved since is refused with `TaskLockError`) and writes only changed tasks (Lua `H_WRITE`, fenced on lock token + counter); a duplicate id throws; a warm reader fetches only ids changed since its counter (`H_DELTA`). New lists start in the **old** format (a code rollback must never strand a list) — convert them in Admin → Task storage. `deleteVersion` (under the list lock) and `deleteProject` delete every key via `listStorageKeys()`. Admin → Task storage also has **Database cleanup** (`leftovers` / `oldBackups` in `lib/task-storage-admin.js`, recomputed server-side at delete time): unused keys (legacy `sprint:{slug}` / `labels:{slug}` once migrated, retired root-list keys, activity logs of deleted tasks) and the old `tasks:` copies of converted lists. `deleteTask()` deletes the removed tasks' `taskhistory:` lists. Snapshots: the list and detail read summaries from the `snapshots-meta` hash (`snapshotSummaries()` in `lib/snapshot-store.js`, backfilled once per old snapshot) — never read snapshot bodies to list them Conversion / revert per list: Admin → Task storage (`components/TaskStorageTab.js`, `server/api/admin/task-storage.js`, `lib/task-storage-admin.js`; superadmin; verified read-back, auto-undo on mismatch; the old string is left as a stale backup — never read it directly once converted). Read lists only through `loadTasks` / `listTasksByVersion` / `statusCounts` / `readTaskLists`, write only through `saveTasks()`, and delete with `listStorageKeys()` — a raw `kv.get/set('tasks:…')` is wrong for a converted list (Upstash bandwidth limit hit 2026-12-09)
- Task-list writes go through `saveTasks()` inside `withTaskLock()`; the save is fenced on the lock token and throws `TaskLockError` (503, replayed by the client) if the lock expired mid-cycle. Never `SET` a `tasks:` key directly
- Slug = lowercased kebab-case project name (immutable after creation)
- Status values: `backlog | todo | in-progress | need-rework | in-review | blocked | done | obsolete` (extendable via custom columns). `in-review` is labelled **QA Review**; `need-rework` is **Rework**
- QA flow (`lib/qa-store.js`): a story moved to `in-review` gets `task.qa.state = 'review'` and QA accounts are notified. Verdicts go only through `POST /api/projects/{slug}/qa` (`qa:review`): pass → `done` (cascade closes sub-tasks; unmet acceptance needs `allowUnmet`), dev-pass → stays `in-review` with `qa.devPass = { by, at }` (QA board tab *Dev passed* = `devPassed` in `qaQueue()`, out of *Waiting*) ("passed on dev environment"; one per handover — rework and re-entering review clear it; not counted as a review in person stats), rework → `need-rework` with a required note (comment + notification; shown wherever tasks are listed — board/sprint cards, list view (TaskTree), sprint planner, epics, My tasks, people pages — and the card modals, for the story and its sub-tasks, via `reworkNote()` in `lib/qa-note.js` (keyed on `qa.state === 'rework'`, not the status: it survives the dev moving the story on to In progress, clears on re-entering review or done); a new task list must show it too), placed in the active sprint (else next planned). `updateTask(..., { ifStatus })` rejects a second verdict (409). `task.qa` is server-owned — the task PUT routes drop it from bodies. A QA assigned to a story cannot pass it; leads can. Role changes: `PUT /api/assignees/{name} { role }` (never own role; Manager only by an admin; a superadmin may set any role on anyone, admins included — others: team roles on team members only; crossing the admin/member line clears the personal `permissions` list so the new role's policy applies)
- Status pickers list only what the viewer can set — never a greyed-out option. `statusOptions(columns, task, hide)` takes a predicate (current status always kept); boards pass `s => !statusAllowedForUser(s)`, cards/forms pass `statusBlockedFor(user)` (`lib/roles.js`: leads nothing; others the role-aware blocklist; designers also every QA column via `isQaStatus()` = in-review, need-rework, `review`, `qa-*`). Same for `SubtaskList` / `CellPeekModal` (`statusAllowed` prop). A new picker must do the same
- `in-review` can never be blocklisted (`NEVER_RESTRICTED` in `lib/role-policy.js`, stripped on read and save; the Roles settings card doesn't offer it): moving a story from In progress to QA Review is every dev's/QA's hand-off right
- Designers skip QA: `restrictedStatusesFor(role, list)` = the project blocklist minus `done`, plus in-review / need-rework; the task PUT routes also refuse any `isQaStatus()` for a designer (only a *changed* status is judged). Used by `login.js` and `scopeUserToProject()`. Leads unaffected
- Priority values: `low | medium | high`
- Project status: `active | on-hold | archived`
- CSS: add new classes to `globals.css`; no inline styles for layout (use existing utility classes)
- Tailwind utilities only in `components/ui/` and files listed with `@source` in `styles/app.css` (currently Nav, MoreMenu). Tailwind does **not** scan views/ — a utility class there silently does nothing. New file using utilities → add an `@source` line
- Menus/popovers: use `components/ui/dropdown-menu` (via `MoreMenu` for ⋯ actions), not a hand-rolled outside-click menu. shadcn colour names (`bg-primary`, `text-muted-foreground`, `bg-accent`) map to app tokens — app `--accent` = shadcn `primary`, app `--muted` = shadcn `muted-foreground`
- UI: navigation belongs to the Nav/project bar only — never repeat section links as header buttons. A page header holds its primary action (one `btn-primary`) and at most a view switch; everything secondary goes in a `MoreMenu`. Rows show one primary action + `⋯`
- Colours: never hard-code a hex for a surface or for text. Use the tokens in `:root` (`--bg`, `--surface`, `--card`, `--surface-2`, `--border`, `--text`, `--muted`, `--hover`, `--overlay`), `--on-accent` for ink sitting on an `--accent` fill, and the `--tint-{hue}-bg` / `--tint-{hue}-fg` **pairs** for status chips — every one has a dark counterpart under `html[data-theme="dark"]`. A pale hex paired with dark ink is the exact combination that turns invisible in dark mode. Saturated fills (priority dots, user-chosen label/column colours) can stay literal
- Anything that genuinely must stay a literal goes in the "Dark-mode exceptions" block at the bottom of `globals.css`. If a colour arrives from data, pass it in as `--status-color` and derive the wash/ink in CSS — inline styles can't tell which theme is on
- No TypeScript — plain JS throughout

---

## Dev Workflow

```bash
npm run dev     # start dev server
npm run build   # production build
npm run start   # production server
```

Env vars: see `.env.example`. Required — `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `AUTH_SECRET`, `SUPERADMIN_PASSWORD_HASH`.

```bash
node scripts/set-superadmin.js '<password>'   # prints AUTH_SECRET + password hash
node scripts/hash-passwords.js --dry-run      # migrate plaintext passwords in Redis
```

---

## Graphify Integration

Before task: read Graphify for relevant context (architecture, decisions, prior work).
During task: add discoveries, decisions, arch changes.
After task: sync new knowledge, decisions, status changes, relationships.

Never finish task without Graphify update.

---

## Priority Order

1. Safety (no data loss, no auth bypass)
2. User request
3. Graphify consistency
4. Token minimization
5. Formatting
