import { Fragment, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  UserCheck,
  Users,
  Compass, FolderKanban, ListTree, KanbanSquare, Inbox, Timer, Hash, Layers, FileText,
  BarChart3, Bell, ShieldCheck, Settings, HelpCircle, Search, ArrowUp, ArrowRight, X, ClipboardCheck, Bot,
} from 'lucide-react'
import Nav from '../components/Nav'
import { isSuperAdmin, isNestingCapped } from '../lib/client-permissions'
import { FIBONACCI_POINTS } from '../lib/story-points'
import { SUBTASK_STATUSES } from '../lib/subtask-status'
import { roleLabel as roleName } from '../lib/roles'

const sec = id => SECTIONS.find(x => x.id === id)

// How to use the tool, in the order a new person meets it. Written against what the
// app actually does — when a rule changes (cadence defaults, who may add what), the
// matching section here changes with it. Sections marked `admin` show only to admins.
const SECTIONS = [
  { id: 'start', title: 'Getting around', icon: Compass },
  { id: 'projects', title: 'Projects', icon: FolderKanban },
  { id: 'mytasks', title: 'My tasks', icon: UserCheck },
  { id: 'teams', title: 'Teams', icon: Users },
  { id: 'stories', title: 'Stories and tasks', icon: ListTree },
  { id: 'board', title: 'Tasks: list, board, calendar', icon: KanbanSquare },
  { id: 'backlog', title: 'Backlog', icon: Inbox },
  { id: 'sprints', title: 'Sprints', icon: Timer },
  { id: 'qa', title: 'QA review', icon: ClipboardCheck },
  { id: 'points', title: 'Story points', icon: Hash },
  { id: 'epics', title: 'Epics', icon: Layers },
  { id: 'versions', title: 'Project Version', icon: FileText },
  { id: 'insights', title: 'Insights', icon: BarChart3 },
  { id: 'notifications', title: 'Notifications and saving', icon: Bell },
  { id: 'mcp', title: 'AI assistants (MCP)', icon: Bot },
  { id: 'roles', title: 'Who can do what', icon: ShieldCheck },
  { id: 'admin', title: 'For admins', icon: Settings, admin: true },
  { id: 'faq', title: 'Common questions', icon: HelpCircle },
]

// The four things a new person does first, in order.
const QUICK_START = [
  { n: 1, title: 'Open your project', text: 'Projects → Open. The project bar shows its sections.', to: 'projects' },
  { n: 2, title: 'Find your work', text: 'Tasks → Board. Stories are cards; their tasks sit under them.', to: 'board' },
  { n: 3, title: 'Update as you go', text: 'Set each task: Not started, In progress, In review, Done.', to: 'stories' },
  { n: 4, title: 'Follow the sprint', text: 'Sprints → Current sprint. It closes Friday, restarts Monday.', to: 'sprints' },
]

export default function Guide({ currentUser }) {
  const superAdmin = isSuperAdmin(currentUser)
  const isAdmin = !!(currentUser?.isAdmin || currentUser?.role === 'admin' || superAdmin)
  const capped = isNestingCapped(currentUser)
  const roleLabel = superAdmin ? 'Super admin' : roleName(currentUser?.role)
  const sections = useMemo(() => SECTIONS.filter(s => !s.admin || isAdmin), [isAdmin])
  const [active, setActive] = useState(sections[0].id)
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState(new Set())

  // Highlight the section being read in the contents list.
  useEffect(() => {
    const els = sections.map(s => document.getElementById(s.id)).filter(Boolean)
    if (!els.length || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(entries => {
      const visible = entries.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      if (visible[0]) setActive(visible[0].target.id)
    }, { rootMargin: '-120px 0px -60% 0px' })
    els.forEach(el => io.observe(el))
    return () => io.disconnect()
  }, [sections])

  // Search: hide sections whose text does not contain every word typed.
  useEffect(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) { setHidden(new Set()); return }
    const out = new Set()
    for (const s of sections) {
      const text = (document.getElementById(s.id)?.textContent || '').toLowerCase()
      if (!words.every(w => text.includes(w))) out.add(s.id)
    }
    setHidden(out)
  }, [query, sections])

  const shown = sections.filter(s => !hidden.has(s.id))
  const subStates = SUBTASK_STATUSES.map(s => s.label).join(', ')

  return (
    <>
      <Nav />
      <main className="page guide-page">
        <header className="guide-hero">
          <div className="guide-hero-text">
            <span className="guide-eyebrow">Guide</span>
            <h1>How to use the Task Manager</h1>
            <p>From your first project to closing a sprint — everything in one place.</p>
            <span className="guide-role">Showing what a <strong>{roleLabel}</strong> can do</span>
          </div>
          <label className="guide-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              placeholder="Search the guide…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              aria-label="Search the guide"
            />
            {query && <button type="button" className="guide-search-clear" onClick={() => setQuery('')} aria-label="Clear search"><X /></button>}
          </label>
        </header>

        {!query && (
          <ol className="guide-quick" aria-label="Quick start">
            {QUICK_START.map(q => (
              <li key={q.n}>
                <a href={`#${q.to}`} className="guide-quick-card">
                  <span className="guide-quick-n">{q.n}</span>
                  <strong>{q.title}</strong>
                  <span>{q.text}</span>
                  <ArrowRight className="guide-quick-arrow" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ol>
        )}

        <div className="guide-layout">
          <nav className="guide-toc" aria-label="Guide contents">
            <span className="guide-toc-title">On this page</span>
            {sections.map((s, i) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                className={`guide-toc-link${active === s.id ? ' is-active' : ''}${hidden.has(s.id) ? ' is-dim' : ''}`}
              >
                <span className="guide-toc-n">{String(i + 1).padStart(2, '0')}</span>
                {s.title}
              </a>
            ))}
          </nav>

          <article className="guide-body">
            {query && shown.length === 0 && (
              <div className="guide-empty">Nothing in the guide mentions “{query}”. Try another word, or <button type="button" className="guide-linkish" onClick={() => setQuery('')}>clear the search</button>.</div>
            )}
            {query && shown.length > 0 && (
              <div className="guide-results">{shown.length} section{shown.length === 1 ? '' : 's'} mention “{query}”</div>
            )}

            <Section s={sec('start')} hidden={hidden}>
              <p>The app has two bars at the top.</p>
              <ul>
                <li><strong>Top bar</strong> — this <em>Guide</em>, <em>Projects</em> (the home page), <em>My tasks</em>, <em>Teams</em> (managers and team leads), the theme picker (🎨 — ten light and dark themes, or <em>Match system</em> to follow your device), your notifications and your account menu (sign out, and Admin / Access control if you have them).</li>
                <li><strong>Project bar</strong> — appears once you open a project. It shows where you are and the project's sections: <em>Tasks, Backlog, Sprints, QA Review, Epics, Project Version, Insights</em>. You only see the sections you have access to.</li>
              </ul>
              <Tip>Every task has a share link (🔗 on its card). Opening it takes the other person straight to that task.</Tip>
            </Section>

            <Section s={sec('projects')} hidden={hidden}>
              <p>The home page lists every project you can see. Search, or open <em>Filters</em> to narrow by status, priority or person.</p>
              <ul>
                <li><strong>Open</strong> takes you to the project's tasks.</li>
                <li>The <strong>⋯</strong> menu on a card holds rename and delete (admins only).</li>
                <li>Each card shows the latest version and the project's status (On hold, Archived) and priority.</li>
              </ul>
            </Section>

            <Section s={sec('mytasks')} hidden={hidden}>
              <p><strong>My tasks</strong> in the top bar lists every story and task assigned to you, across all the projects you can see.</p>
              <ul>
                <li>It opens on <strong>In progress</strong> — what you are working on now, Blocked and Rework included. Switch to <strong>To do</strong> (Backlog, To Do, Up Next), <strong>In review</strong> (QA Review and other QA columns), <strong>Done</strong> (finished in the last 30 days) or <strong>All open</strong>. Each tab shows its count.</li>
                <li><strong>List / Board</strong> (next to the search box) — <em>Board</em> shows the same tasks in four columns: To do, In progress, In review and Done (last 30 days). Each card keeps its real status. Drag a card to another column to change its status; columns you are not allowed to move it to fade out while you drag, and if the project refuses the move the card goes back with the reason. Click a card to open it.</li>
                <li>Open work is grouped by due date: Overdue, Due today, Next 7 days, Later, No due date. Higher priority comes first within a group.</li>
                <li><em>+ Add task</em> adds a task without leaving the page: pick the project, then search for the story it belongs under — by ID (<em>ENG-1390</em> or just <em>1390</em>), words from the title, or version; ↑/↓ and Enter work. The search covers every version list and the task lands in that story's list. Team leads, managers and admins can also add a new story and choose its list. It is assigned to you unless you change that.</li>
                <li>Long lists show 50 stories per section; <em>Show more</em> reveals the rest.</li>
                <li>Each row is marked <em>Story</em> or <em>Task</em>. Tasks sit folded under their story: the strip below it says how many — click it to open them. One story opens at a time; opening another closes the last. When only a task is yours, its story is shown as the heading (click the title to open the story).</li>
                <li>Work QA sent back shows its note. Click a task to open it as a card right here — status, details, tasks, comments; change its status or tick acceptance criteria without leaving the page. The same goes for task lists on people pages, Insights, Backlog and Epics. <em>Open in project ↗</em> (or Cmd/Ctrl-click) goes to the task page.</li>
                <li><strong>My team</strong> (switch at the top right) appears when people report to you. It opens with <strong>Team progress</strong>: one row per person — In progress, To do, In review, Blocked, Overdue, Done this week and in 30 days, with a team total. Click a row to show only that person. <em>Copy update</em> copies a plain-text progress update (done this week, in progress, blocked, per person) to paste into chat or email. Below it are each person's tasks with their counts, including people who report to your team leads. <strong>Managers</strong> see every team, and can narrow to one team lead's team. You only see projects you have access to yourself.</li>
                <li>Who is on a team is set under Admin → Users — see <em>Teams</em> below.</li>
              </ul>
            </Section>

            <Section s={sec('teams')} hidden={hidden}>
              <p>A team is a <strong>team lead</strong> plus the people who report to them. Teams decide what <em>My team</em> and the <em>Teams</em> page show.</p>
              <h3>Set up a team</h3>
              <ol>
                <li>Open <em>Admin → Users</em> (admins and managers).</li>
                <li>Give the lead the <strong>Team lead</strong> or <strong>Manager</strong> role — only those two can lead a team.</li>
                <li>On each member's row, set <strong>Reports to</strong> to the lead. Set it back to <em>Nobody</em> to take someone off the team, or pick another lead to move them.</li>
              </ol>
              <p>Someone can report to only one lead, and the lead must be above them: <strong>Dev / QA / Designer → Team lead or Design lead → Manager</strong>. Devs, designers and QA report to a team lead, design lead or manager; team leads and design leads report to a manager; and a manager can report only to another manager. <em>Reports to</em> only offers people who fit. Changing someone's role clears any link that no longer fits (you're told which), as does making someone an admin. Loops (A reports to B, B reports to A) are refused. Deleting a lead leaves their people with no lead; renaming one carries over.</p>
              <h3>The Teams page</h3>
              <ul>
                <li><strong>Managers and admins</strong> see every team, with an <em>Overview</em> comparing them: people, open, overdue, rework, done and points in the last 30 days, the share done on time, and how often QA passed work first time. <strong>Team leads</strong> see their own team.</li>
                <li>A team's page shows its lead and members, open and overdue work, what was done in the last 30 days, a weekly throughput chart, open work by status, and each person's workload with the late part in red.</li>
                <li><em>Team performance</em> (last 30 days): work done on time, typical time to finish, stories and tasks finished, how often QA sent work back, sprint carry-overs and blocked work.</li>
                <li><em>Member performance</em> puts everyone on the team side by side — open, overdue, done, points, on time, QA first pass, sent back, typical time. Click a column header to sort.</li>
                <li>Click a person's name for their performance page, <em>Tasks</em> under it for their task list, or <em>All tasks</em> for the whole team (<em>My tasks → My team</em>).</li>
                <li>Numbers only cover projects you can open yourself. A task shared by two members counts once in the team total.</li>
              </ul>
              <Tip>Older tasks don't record when they were finished, so “done in the last 30 days” uses their last change for those.</Tip>
              <h3>Performance pages</h3>
              <p>Every person has a performance page. Click a name or avatar anywhere — task list, board, sprint board, QA board, Insights workload and People, Teams, Admin, comments — or pick <em>My performance</em> from your account menu.</p>
              <ul>
                <li>Switch the window at the top — <em>7d, 30d, 90d</em> (30 days by default). Open and overdue work, what was done in that window (and how much of it on time), a 12-week throughput chart, and open work by status.</li>
                <li><em>Quality &amp; flow</em>: how often QA passed their stories first time, how often work was sent back, the typical time from start to done, sprint carry-overs, comments written and — for QA — reviews given.</li>
                <li>Their open and recently finished tasks, and a per-project breakdown — open, overdue, done, points, on time, QA first pass, sent back and typical time for each project. Use the project picker at the top to look at one project. A name clicked in Insights → People opens on that project and window.</li>
              </ul>
              <Tip>Who can open whose page: everyone sees their own; team leads see the people under them; managers and admins see everyone. A name you can't open shows as plain text. Numbers only cover projects you can open yourself.</Tip>
            </Section>

            <Section s={sec('stories')} hidden={hidden}>
              <p>Work is a tree with two kinds of item:</p>
              <div className="guide-pair">
                <div className="guide-pair-card">
                  <strong>Story</strong>
                  <p>A piece of value the team delivers. Stories move across the board's columns, get planned into sprints and can belong to one or more epics. A story can carry a <em>user story</em> (As a… I want… so that…) and <em>acceptance criteria</em> — what must be true before it counts as done. Both can be filled in when you add the story or later on its card.</p>
                </div>
                <div className="guide-pair-card">
                  <strong>Task</strong>
                  <p>The steps that build a story. A task has only these statuses — <em>{subStates}</em> — set from the task's row, or by dragging it with the Tasks board or sprint board switched to <em>Tasks</em>. (Tasks used to be called <em>sub-tasks</em>.) <em>In review</em> on a task means a teammate is checking it; it is not the QA step — QA reviews the whole story — so on the QA board it shows only under <em>Tasks in review</em>, for QA to see.</p>
                  <p><strong>Obsolete</strong> — for a story or task that turned out not to be needed. It is closed but not done: it leaves My tasks, progress bars, sprint scope and carry-over, Insights, people stats and reminders, and sits in the <em>Obsolete</em> column at the end of the board so it can be reopened. A story marked Obsolete takes its open tasks with it (done ones stay done). Only team leads, managers and admins can mark a <em>story</em> obsolete; anyone who can move a task can mark it obsolete.</p>
                  <div className="guide-states">
                    {SUBTASK_STATUSES.map(st => <span key={st.status} className={`subtask-status subtask-status--${st.status} subtask-status--static`}>{st.label}</span>)}
                  </div>
                </div>
              </div>
              <p><strong>A task needs hours before work on it starts</strong> — how long the work is expected to take (0.5 = 30 minutes). You can add one without them, but it can't move to In progress, In review or Done until someone fills them in: picking the status asks for the hours, or type them on its card. Its assignee can set them, as can anyone who may edit tasks. Once it has started, hours can be changed but not removed. This applies to everyone, leads and admins included. A story shows the total of its tasks on its card. A story can't move to Done (or pass QA) while it has an open task without hours; mark the ones no longer needed Obsolete.</p>
              <p>Tasks can have their own tasks. Every level counts towards the story's progress, shown on the strip under its card.</p>
              <p><strong>Assignees</strong> — a story or task can only be assigned to people added in the task manager (Admin → Users). Pick them from the list; a name that isn't there can't be typed in. A name already on an older task stays until someone removes it. Imports drop names that aren't in the list (the task is still imported).</p>
              <Tip>{capped
                ? 'You can add tasks under any story (and under its tasks). New stories are added by people with the “Add user stories” permission in this project — by default team leads, managers, admins and QA.'
                : 'Who may add user stories is the “Add user stories” permission — by default team leads, managers, admins and QA; devs and designers add tasks. A super admin can change it per role and per project in Settings → Roles — and, with a project picked there, give it to one person in that project only (People with extra rights) — or per person (Admin → Users → Access) and per group.'}</Tip>
            </Section>

            <Section s={sec('board')} hidden={hidden}>
              <p>The Tasks page has three views — switch at the top right. It shows the project's <strong>latest version</strong>; the <em>Version</em> button above the list (marked <em>Latest</em> when it is) switches to another version's list. New stories — from here, Backlog, <em>+ Add task</em> or the Claude connector — land in the latest version unless you have picked another version.</p>
              <p>To keep the page fast, stories that were <strong>closed (Done or Obsolete) more than 30 days ago</strong> are not loaded, together with their tasks. A button beside the status counts says how many are hidden — <em>Show all</em> loads them for that visit. A link to one of those tasks loads everything by itself.</p>
              <p>The list and the board load <strong>50 stories at a time</strong> (each with all its tasks); <em>Show more stories</em> at the bottom loads the next 50. Search, filters and sort run on the server over the whole list, so a search finds a task even in a story that isn't loaded yet. The status counts always cover the whole list. The calendar loads the month on screen, plus up to 100 unscheduled open tasks.</p>
              <h3>Board</h3>
              <ul>
                <li>The switch at the top left picks what the cards are. <strong>Stories</strong>: one card per story, its tasks folded under it. <strong>Tasks</strong>: one card per task in its own columns ({subStates}), each naming its story; drag a card or use its status pill to move it. Search there also matches the story's title or ID. The board remembers your choice per project.</li>
                <li>In the Stories view, drag a story to another column to change its status.</li>
                <li>A story's tasks are folded into a strip under its card that shows how many there are and how far along they are — click it to open them. Only one story is open at a time: opening another folds the last one. Each task has its own status pill — pick <em>{subStates}</em> right there — and <em>+ Add task</em> sits at the bottom of the open list. While you search or filter, a story shown only because of a task says how many of its tasks match. Tasks don't drag here — set the switch to <em>Tasks</em> for that.</li>
                <li><strong>Moving a story to Done closes its open tasks.</strong> Moving it anywhere else leaves task statuses as they are. Finished tasks are never reopened.</li>
                <li>If a story has acceptance criteria that are not all met, moving it to Done asks you to confirm.</li>
                <li>Every task has a <strong>Team</strong> — Frontend, Backend, Mobile, Design or QA (optional; one or more). The list is the same in every project and can't be edited.</li>
                <li>Click a card (or a task under it) to open the <strong>task card</strong> — the same card the list, sprint board, calendar and QA board open: every detail, status, sprint, acceptance criteria and checklist to tick, tasks, comments and QA history. <em>Edit</em> changes the fields, the <em>⋯</em> menu holds <em>Activity log</em> (the history) and <em>Archive</em> (puts it away), and <em>Open in project ↗</em> links to it. Links in a description or comment are clickable; a long description in the edit form has <em>Expand — show all</em>, and its box can be dragged taller. Anyone who can open the card can comment — type <em>@name</em> to mention someone and they are notified. The 💬 on a card opens the same card. A story QA sent back shows the reason at the top.</li>
                <li><em>Filters</em> narrows by status, priority, category, team, dates or person. A story shown faded is there only because one of its tasks matches.</li>
              </ul>
              <h3>List</h3>
              <p>The same tree as a table — status, sprint, priority, points, people, due date and ID in columns, with team, epics and category beside the title. Click a title to open the full task card (every detail; <em>Edit</em>, <em>Sprint</em>, comments and activity right there). Change a status right from its pill, expand a story to see its tasks, drag rows to reorder or re-nest, and use a row's <em>⋯</em> menu to add a task, edit, copy a link, open its board, comment (opens the task card), archive, or <em>Add to sprint…</em> (team leads, managers and admins; a task goes with its story). Leads can also pick <em>Move to version…</em> on a story to move it, with all its tasks, to another version — its ID, sprint, epics, comments and history go with it.</p>
              <h3>Calendar</h3>
              <p>Tasks on their due dates. Click a task to open its task card. Click a day to see what is due and add a task on that day.</p>
            </Section>

            <Section s={sec('backlog')} hidden={hidden}>
              <p>Stories that are not planned yet. A new story starts here unless you give it a status. The backlog is grouped by epic, so you can see what is waiting for each piece of work — a story in several epics is listed under each of them.</p>
              <p>Planning a story into a sprint moves it to <em>To Do</em>.</p>
            </Section>

            <Section s={sec('sprints')} hidden={hidden}>
              <p>A sprint is a fixed slice of time the team commits a set of stories to. The page has four tabs: <em>Current sprint, Plan, All sprints, Metrics</em>.</p>
              <h3>How the cadence works (default)</h3>
              <ol className="guide-steps">
                <li>Sprints run <strong>two weeks, Monday to Friday</strong>.</li>
                <li><strong>At the end of the last Friday</strong> the sprint closes by itself. Every unfinished story moves into the next sprint, and its ↻ counter goes up so slipping work stands out.</li>
                <li><strong>A story in QA Review counts as complete for the sprint</strong> — in its progress, points done, burndown and velocity, with its tasks — and is not carried over: the dev work is finished and QA reviews it from the QA board. If QA sends it back, it moves to Rework in the sprint that is running then. Stories in <em>Rework</em> are not complete. Sprints closed before this rule keep the numbers they closed with.</li>
                <li>The <strong>next sprint is always opened</strong> at close, and it <strong>starts by itself on the following Monday</strong>.</li>
                <li><strong>Complete sprint</strong> appears on the sprint's last day. Completing it then does the same as the automatic close — you will see the next sprint as <em>Up next</em>, still starting on Monday.</li>
              </ol>
              <h3>Running a sprint</h3>
              <ul>
                <li><em>Plan</em> — pick stories from the backlog into a sprint. Their tasks come along automatically. <strong>QA, team leads, design leads, managers and admins</strong> can add, move and remove stories — here, from a story's <em>Sprint</em> field on its card, from <em>Add to sprint…</em> in the list, or from the Backlog (the <em>Add stories to sprints</em> permission, changeable per project in Settings → Roles). Creating, editing, starting and completing sprints stays with leads, managers and admins. Click a story's title (either list) to open its card right there — details, status, tasks, acceptance criteria.</li>
                <li><em>Current sprint</em> — the sprint's goal, description, days left, progress, and its own board. The board has the same <strong>Stories / Tasks</strong> switch as the Tasks board: one card per story, or one card per task to drag between {subStates}. Filter the board by <strong>Team</strong> and by <strong>person</strong> (or <em>Me</em>, or <em>Unassigned</em>): a story stays when it or any of its tasks matches, and the column counts follow the filter. Tasks are folded into a strip under each card (click it to open; one story open at a time, like the Tasks board). Click a card or task to open its task card right there.</li>
                <li><strong>Edit</strong> a sprint's name, goal, description, dates and capacity from <em>Current sprint</em>, <em>Plan</em> (beside the sprint picker) or <em>All sprints</em> — team leads, managers and admins.</li>
                <li><em>Metrics</em> — burndown, velocity and what was carried over, for every sprint.</li>
              </ul>
              {isAdmin && <Tip>Admins can change all of this in <em>Sprints → ⚙ Settings</em>: length, start and end day, auto-close, auto-start, always opening the next sprint, and allowing early completion. The same window has <em>Sprint board columns</em>: untick a status to leave its column off the sprint board (a view only — the status can still be set; a hidden column of open work comes back while a sprint story is in it, hidden Done/Obsolete stay hidden).</Tip>}
            </Section>

            <Section s={sec('qa')} hidden={hidden}>
              <p>The <em>QA Review</em> tab in the project bar is where finished stories get checked before they count as done.</p>
              <ol className="guide-steps">
                <li><strong>Hand it over.</strong> When a story is built, its dev moves it to the <em>QA Review</em> column. It appears on the QA board and the project's QA accounts get a notification. <strong>Every task must be finished first</strong> — Done or Obsolete, not just In review — for everyone, leads and admins included; the move is refused with a message naming the open tasks. An imported story in QA Review with open tasks comes in as In Progress.</li>
                <li><strong>Tasks in review</strong> on the QA board lists every task someone set to <em>In review</em>, with its story — open a card to see it and comment. There is no Pass or Send back there: QA's verdict is on the whole story.</li>
                <li><strong>QA checks it</strong> against the user story and acceptance criteria shown on the card. <em>Open card</em> (or the story title) opens the story's task card right there — user story, description, tasks, comments, QA history — with <em>Send back</em>, <em>Dev pass</em> and <em>Pass QA</em> at the bottom. Tick acceptance criteria off as you check them.</li>
                <li><strong>Dev pass</strong> (optional) records that it passed on the development environment. The story moves from <em>Waiting for QA</em> to the <em>Dev passed</em> tab (next to <em>Passed</em>), still in QA Review with a <em>Passed on dev</em> chip, and the people on it are notified. Pass QA or Send back from there. Send back clears it — the next build needs a dev pass again.</li>
                <li><strong>Pass QA</strong> moves it to <em>Done</em> (any open tasks close with it). Unmet acceptance criteria ask for confirmation first.</li>
                <li><strong>Send back</strong> needs a note saying what to fix. The story moves to the <em>Rework</em> column of the current sprint (pulled in from a later sprint if needed), the note is added to its comments, and the people on it are notified. The note shows as <em>↩ QA: …</em> wherever the story is listed — task board, list view, sprint board, sprint planning, epics, My tasks, people pages — at the top of the card when opened, and on its tasks. It stays while the dev works on the fix — even after moving the story out of Rework to In progress — and goes once the story is handed back to QA Review or done.</li>
                <li>The dev fixes it and moves it to <em>QA Review</em> again. The card shows which round it is on.</li>
                <li>Each tab can be searched, filtered by person and sorted — <em>Sort by</em> oldest or newest, priority, points, most rounds, sprint, assignee or title. The choice stays in the link (<code>?sort=</code>), across tabs.</li>
              </ol>
              <Tip>Verdicts are given by QA, team leads, managers and admins. A QA who is assigned to a story cannot pass it themselves. QA can also move a story straight to <em>Done</em> from any board, list or card — except a story they are assigned to. Devs cannot move a story to Rework or Done on their own — that comes from QA.</Tip>
            </Section>

            <Section s={sec('points')} hidden={hidden}>
              <p>Story points estimate size, not hours. They use the Fibonacci scale:</p>
              <div className="guide-points">
                {FIBONACCI_POINTS.map(p => <span key={p}>{p}</span>)}
              </div>
              <p>The gaps grow on purpose — past a few points nobody can tell a 6 from a 7. Bigger than {FIBONACCI_POINTS[FIBONACCI_POINTS.length - 1]}? Split the story. Tasks don't need points (they need hours to start); a story needs points as soon as work on it starts (below).</p>
              <Tip>A <strong>story must have story points before it moves past To do</strong> — into In Progress, Blocked, QA Review, Rework, Done or any other column — for everyone, leads included. Only Backlog, To Do and Obsolete are open to a story without points. Moving an unestimated story on (dragging it, picking the status, saving the edit form, or passing it on the QA board) is refused with a message; add points on its card first, or set points and status together in the edit form. Points can't be removed from a story once it has started. An imported story with a started status and no points comes in as To Do. Tasks don't need points; old stories already past To do without points can stay where they are until they move.</Tip>
            </Section>

            <Section s={sec('epics')} hidden={hidden}>
              <p>An epic groups related stories — across versions — into one larger piece of work, with its own owner, dates and progress. A story can be in <strong>several epics</strong> at once: tick them on the story's card, pick them from the epic menu on its Backlog row, or link it from the Epics page (it keeps its other epics). It counts towards each epic's progress. Unlinking takes it out of that one epic only. Tasks follow their story.</p>
            </Section>

            <Section s={sec('versions')} hidden={hidden}>
              <p>The written requirements for the project, kept as numbered versions. Anyone with access can read every version and compare two of them side by side. Changes come in as <strong>proposals</strong>: someone suggests an edit, and an admin promotes it into a new version or rejects it.</p>
            </Section>

            <Section s={sec('insights')} hidden={hidden}>
              <p>One page on how the project is going: overall progress, the current sprint's burndown (points left each day against the ideal line), where stories sit in the pipeline, sprint history (committed vs done) with velocity, the QA queue and first-time pass rate, what needs attention (overdue, due within 7 days, keeps slipping), who has what open (and how much of it is late), and epics in progress. Hover a chart for exact numbers; the sprint history also has a table.</p>
              <p><strong>People</strong> — each person's work done and efficiency in this project over the last 7, 30 or 90 days: open and overdue work, tasks and points done, on-time rate (finished by the due date), QA first-pass rate, times sent back, typical time to finish (median days from start to done) and a done-per-week trend. Sort by any column; click a name for the full performance page. You see yourself, a team lead sees their team, and managers and admins see everyone. A task with two people counts in full for each.</p>
            </Section>

            <Section s={sec('notifications')} hidden={hidden}>
              <ul>
                <li>The bell shows when you are assigned, mentioned, or a task you are on changes or is running late. Click one to jump to the task.</li>
                <li>Changes show on screen immediately and save in the background. The sync indicator tells you if anything is still saving — wait for it before closing the tab or signing out.</li>
                <li>If you are offline or the server is busy, your changes wait and send themselves when it is back.</li>
                <li>You stay signed in while you use the app; after <strong>7 days without using it</strong> you are signed out and sign in again. Changing your password signs out your other sessions straight away.</li>
              </ul>
            </Section>

            <Section s={sec('mcp')} hidden={hidden}>
              <p>Connect an AI assistant — Claude Code, Cursor, Claude Desktop — to the task manager, so you can ask it things like “what is on my plate this sprint?”, “add a task under ENG-123”, or “summarise the QA queue”.</p>
              <p><strong>Every account</strong> can connect. The assistant acts as you, with your own rights: it sees only the projects you can see and can only do what you could do in the app.</p>
              <p><strong>Recommended — sign in (claude.ai, Claude Desktop, Claude Code):</strong></p>
              <ol>
                <li>Add a custom connector with the server URL <code>/api/mcp</code> on this site (Settings → Connectors → Add custom connector). On a Claude Team or Enterprise plan an owner adds it once for the whole team. Claude Code: <code>claude mcp add --transport http task-manager &lt;URL&gt;</code>, then <code>/mcp</code> → Authenticate.</li>
                <li>Each person clicks <em>Connect</em>, signs in to the task manager with their <strong>own</strong> account and clicks <em>Allow</em>. Claude then acts as that person — never as whoever added the connector.</li>
              </ol>
              <p><strong>Or a token (tools on your own machine, e.g. Cursor):</strong> account menu → <strong>API tokens (MCP)</strong> → <em>Create token</em>, copy it (shown once) and the setup snippet from the same page. Never put your token in a connector or config other people use — anyone using it acts as you.</p>
              <ul>
                <li>The assistant works <strong>as you</strong>, with your permissions — the same rules as the app (only people allowed to add user stories can add one, QA verdicts need QA rights, and so on). Changes show in history and notifications under your name.</li>
                <li>Task search starts from <strong>your role</strong>: Dev, Designer and QA see their own tasks; Team leads, Design leads and Managers see theirs and their team’s; Admins see everyone’s. Ask for “everyone’s”, “only mine” or name a person to change it; a story’s tasks always show everyone’s.</li>
                <li>It can read projects, tasks, My tasks, sprints, epics, the QA board, Insights, teams and people, and create and edit tasks, change status, comment, tick acceptance criteria, give QA verdicts, create and edit epics, link stories to epics and plan sprints. It cannot delete anything or change admin settings.</li>
                <li>Connected apps and tokens are listed under account menu → API tokens (MCP); <em>Revoke</em> disconnects one at once. A password change disconnects all of them. A token also expires (7 days to a year); a connected app stays signed in while it is used at least once a month. Up to 10 per person.</li>
              </ul>
            </Section>

            <Section s={sec('roles')} hidden={hidden}>
              <div className="guide-table-wrap">
                <table className="guide-table">
                  <thead>
                    <tr><th scope="col">Action</th><th scope="col">Dev</th><th scope="col">Designer</th><th scope="col">QA</th><th scope="col">Team lead</th><th scope="col">Design lead</th><th scope="col">Manager</th><th scope="col">Admin</th><th scope="col">Super admin</th></tr>
                  </thead>
                  <tbody>
                    <Row what="See projects, tasks, sprints, insights, the QA board" r="dgqtlmas" />
                    <Row what="Change status of tasks assigned to you" r="dgqtlmas" />
                    <Row what="Hand a story to QA (QA Review) — once all its tasks are Done or Obsolete" r="dqtlmas" />
                    <Row what="Move your own work straight to Done (design work has no QA step)" r="gtlmas" />
                    <Row what="Add tasks" r="dgqtlmas" />
                    <Row what="Mark your tasks In review, Done or Obsolete" r="dgqtlmas" />
                    <Row what="Mark a story Obsolete (not needed)" r="tlmas" />
                    <Row what="Pass a story or send it back for rework" r="qtlmas" />
                    <Row what="Add stories (default — configurable per project)" r="qtlmas" />
                    <Row what="Add, move or remove stories in a sprint (default — configurable per project)" r="qtlmas" />
                    <Row what="Create, edit, start and complete sprints; manage epics" r="tlmas" />
                    <Row what="Move a story to Done by hand (QA: not a story assigned to them)" r="qtlmas" />
                    <Row what="Move stories into other gated statuses (Rework, Backlog, Blocked)" r="tlmas" />
                    <Row what="See your team's tasks and performance (My team, Teams)" r="tlmas" />
                    <Row what="See your own performance page" r="dgqtlmas" />
                    <Row what="See the performance of people under you" r="tlm" />
                    <Row what="See everyone's performance" r="mas" />
                    <Row what="See every team" r="mas" />
                    <Row what="Manage team members, their roles and who they report to" r="mas" />
                    <Row what="Admin pages: users, groups, holidays, snapshots, audit" r="as" />
                    <Row what="Delete tasks, edit board columns and categories" r="s" />
                    <Row what="Access control: role permissions, groups, project visibility" r="s" />
                  </tbody>
                </table>
              </div>
              <p className="guide-note">This is the default. A super admin can change what each role may do — per project — so your access may differ. Status menus only list the statuses you can set; designers never see QA columns (QA Review, Rework, QA Ready, QA Prod).</p>
            </Section>

            {isAdmin && (
              <Section s={sec('admin')} hidden={hidden}>
                <ul>
                  <li><strong>Admin</strong> (account menu) — users, admins, groups, holidays, snapshots and the audit log. In the Users list, each row has the person's <em>Role</em> (Manager, Team lead, Design lead, Dev, Designer, QA — only admins can make someone a Manager; a super admin can also make someone an Admin or Super admin, or change an admin's role) and <em>Reports to</em> (their team). Sign-in, projects & permissions, rename and remove are in the row's <strong>⋯</strong> menu. Filter by role, or by <em>Can’t sign in</em> to find people with no username or password. Each section has its own link (<code>/admin?tab=audit</code>).</li>
                  {superAdmin && <li><strong>Access control</strong> — what each role may do, globally or per project, and which statuses regular users may not set. Groups bundle permissions and project visibility for many people at once.</li>}
                  <li><strong>Sprint cadence and sprint board columns</strong> — <em>Sprints → ⚙ Settings</em>.</li>
                  <li><strong>Board columns and categories</strong> — <em>Tasks → Board → ⚙ Settings</em> (super admin; columns also from <em>⚙ Board settings</em> on the sprint board — it is the same set of columns): add, rename, recolour, reorder or delete columns, and edit categories. The same menu has the task ID prefix and which statuses assignees may set (leads and admins). Deleting a column that still has tasks asks where they go (QA columns default to <em>In review</em>); every task in it moves, across all versions, and tasks under a story take the closest of their own statuses.</li>
                  <li><strong>Snapshots</strong> — take one before a big change; it can be restored from Admin → Snapshots.</li>
                </ul>
              </Section>
            )}

            <Section s={sec('faq')} hidden={hidden}>
              <Faq q="Why can't I drag a task?">In the board's Stories view only stories drag. Set the switch at the top left of the board to <em>Tasks</em> to drag them, or set the status from the pill on its row or on its card. You can only move tasks assigned to you, unless you may edit tasks.</Faq>
              <Faq q="Why can't I set a task to Done?">A dev's story reaches Done by passing QA: move it to <em>QA Review</em> instead. QA can move a story to Done, unless they are assigned to it. Other gated statuses are set by leads and admins.</Faq>
              <Faq q="Why can't I move my story to QA Review?">One of its tasks is still Not started, In progress or In review. Finish them (Done), or mark ones no longer needed Obsolete, then hand the story over.</Faq>
              <Faq q="Why can't I start or finish my task?">It has no hours yet. Enter them when asked, or on its card, and the status will change.</Faq>
              <Faq q="My story came back in Rework.">QA sent it back — the reason is in its comments and on the QA board's <em>Sent back</em> tab. Fix it, then move it to <em>QA Review</em> again.</Faq>
              <Faq q={'Why don’t I see “Add Story”?'}>Stories are added by team leads, managers and admins. You can add tasks under any story with <em>+ Add task</em>.</Faq>
              <Faq q="Why is the Complete sprint button missing?">It appears on the sprint's last day. Until then the sprint shows the date it can be completed on.</Faq>
              <Faq q="A story keeps moving to the next sprint.">It was unfinished when the sprint closed. The ↻ number on the card is how many sprints it has been carried through — a good sign it needs splitting or a decision.</Faq>
              <Faq q="How do I put people on a team?">Admin → Users: make the lead a Team lead (or Manager), then set <em>Reports to</em> on each member's row.</Faq>
              <Faq q={'Why don’t I see the Teams link?'}>It is for managers, admins and team leads. A team lead with nobody reporting to them sees an empty page until an admin or manager sets up their team.</Faq>
              <Faq q={'I don’t see a project or a section.'}>Access is set per project. Ask an admin to add you to the project or grant the section.</Faq>
            </Section>

            <footer className="guide-foot">
              <span>Still stuck? Ask your project admin.</span>
              <span className="guide-foot-links">
                <a href="#top" onClick={e => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}><ArrowUp aria-hidden="true" /> Back to top</a>
                <Link prefetch={false} href="/">Back to projects</Link>
              </span>
            </footer>
          </article>
        </div>
      </main>
    </>
  )
}

function Section({ s, hidden, children }) {
  const Icon = s.icon
  return (
    <section id={s.id} className="guide-section" hidden={hidden.has(s.id)}>
      <h2>
        <span className="guide-section-icon" aria-hidden="true"><Icon /></span>
        <a href={`#${s.id}`} className="guide-anchor">{s.title}</a>
      </h2>
      {children}
    </section>
  )
}

function Tip({ children }) {
  return <div className="guide-tip"><strong>Tip</strong><span>{children}</span></div>
}

// r: which roles may — d dev, g designer, q QA, t team lead, l design lead, m manager, a admin, s super admin.
function Row({ what, r }) {
  // The marks are drawn; screen readers hear "Yes" / "No" instead of "check mark".
  const mark = on => <td className={on ? 'guide-yes' : 'guide-no'}><span aria-hidden="true">{on ? '✓' : '—'}</span><span className="visually-hidden">{on ? 'Yes' : 'No'}</span></td>
  return <tr><th scope="row">{what}</th>{[...'dgqtlmas'].map(k => <Fragment key={k}>{mark(r.includes(k))}</Fragment>)}</tr>
}

function Faq({ q, children }) {
  return (
    <details className="guide-faq">
      <summary>{q}</summary>
      <p>{children}</p>
    </details>
  )
}
