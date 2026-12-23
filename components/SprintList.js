import { useState } from 'react'
import { startSprint, deleteSprint, dateRange, daysLeft, sprintProgress, SPRINT_STATUS } from '../lib/sprints'
import { SprintFormModal, SprintReviewModal } from './SprintModals'
import MoreMenu from './MoreMenu'

// Every sprint of the project on one timeline: active first, then what is planned in
// date order, then history newest-first.

function StatusChip({ status }) {
  const s = SPRINT_STATUS[status] || SPRINT_STATUS.planned
  return <span className={`epic-status epic-status--${s.tint}`}>{s.label}</span>
}

function Row({ slug, sprint, today, canManage, canPlan, canDeleteCompleted, hasActive, onOpen, onPlan, onEdit, onReview }) {
  const [busy, setBusy] = useState(false)
  const completed = sprint.status === 'completed'
  const p = sprintProgress(sprint)
  const sum = sprint.summary
  // A closed sprint reports its frozen result, not today's state of its stories.
  const done = completed && sum ? sum.completedStories : p.storiesDone
  const total = completed && sum ? (sum.committedStories || 0) + (sum.addedStories || 0) : p.stories
  const left = sprint.status === 'active' ? daysLeft(sprint.endDate, today) : null
  const canDelete = canManage && sprint.status !== 'active' && (!completed || canDeleteCompleted)

  async function act(fn) {
    setBusy(true)
    try { await fn() } catch (e) { alert(e.message) }
    setBusy(false)
  }
  const open = () => (completed ? onReview(sprint) : onOpen(sprint))
  function remove() {
    const warn = completed ? ' Its history leaves velocity and story-flow charts.' : ' Its stories go back to being unplanned.'
    if (confirm(`Delete “${sprint.name}”?${warn} This cannot be undone.`)) act(() => deleteSprint(slug, sprint.id))
  }
  // One or two primary buttons per row; Edit / Delete sit in the ⋯ menu beside them.
  // An active sprint has nothing else, so its Edit stays a button.
  const editInMenu = canManage && sprint.status !== 'active'
  const pct = total ? Math.round((done / total) * 100) : 0

  return (
    <div className={`sprint-row sprint-row--${sprint.status}`}>
      <div className="sprint-row-main" onClick={open} role="button" tabIndex={0}
        aria-label={completed ? `Review ${sprint.name}` : sprint.status === 'active' ? `Open ${sprint.name} board` : `Plan ${sprint.name}`}
        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open() } }}>
        <div className="sprint-row-title">
          <strong>{sprint.name}</strong>
          <StatusChip status={sprint.status} />
          {sprint.autoCompleted && <span className="epic-muted" title="Closed by the cadence at its end date">auto</span>}
        </div>
        <div className="epic-muted sprint-row-dates">
          {dateRange(sprint)}
          {left != null && <> · <span className={left <= 2 ? 'epic-late' : ''}>{left > 0 ? `${left} day${left === 1 ? '' : 's'} left` : 'ends today'}</span></>}
        </div>
        {sprint.goal && <div className="sprint-row-goal">🎯 {sprint.goal}</div>}
        {sprint.description && <div className="sprint-row-desc">{sprint.description}</div>}
      </div>
      <div className="sprint-row-stats">
        <div className="epic-progress" role="progressbar" aria-label={`${sprint.name}: stories complete`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div className="epic-progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <span className="epic-muted">
          {done}/{total} stories
          {completed && sum?.carriedStories > 0 && <> · <span className="sf-carried">{sum.carriedStories} carried</span></>}
          {!completed && (sprint.carriedInStoryIds || []).length > 0 && <> · {(sprint.carriedInStoryIds || []).length} carried in</>}
        </span>
      </div>
      <div className="sprint-row-actions">
        {sprint.status === 'planned' && canPlan && !canManage && (
          <button className="btn-ghost epic-btn-sm" onClick={() => onPlan(sprint)}>Plan</button>
        )}
        {sprint.status === 'planned' && canManage && (
          <>
            <button className="btn-ghost epic-btn-sm" onClick={() => onPlan(sprint)}>Plan</button>
            <button className="btn-primary epic-btn-sm" disabled={busy || hasActive} title={hasActive ? 'Complete the active sprint first' : 'Start this sprint'}
              onClick={() => act(() => startSprint(slug, sprint.id))}>Start</button>
          </>
        )}
        {completed && <button className="btn-ghost epic-btn-sm" onClick={() => onReview(sprint)}>Review</button>}
        {canManage && !editInMenu && <button className="btn-ghost epic-btn-sm" onClick={() => onEdit(sprint)}>Edit</button>}
        <MoreMenu
          label={`More actions for ${sprint.name}`}
          items={[
            { label: 'Edit sprint', onClick: () => onEdit(sprint), hidden: !editInMenu },
            { label: 'Delete sprint…', onClick: remove, danger: true, hidden: !canDelete || busy },
          ]}
        />
      </div>
    </div>
  )
}

export default function SprintList({ slug, sprints, today, canManage, canPlan = canManage, canDeleteCompleted, onOpen, onPlan }) {
  const [editing, setEditing] = useState(null)
  const [reviewing, setReviewing] = useState(null)
  const active = sprints.filter(s => s.status === 'active')
  const planned = sprints.filter(s => s.status === 'planned')
  const completed = sprints.filter(s => s.status === 'completed').slice().reverse()
  const hasActive = active.length > 0
  const rowProps = { slug, today, canManage, canPlan, canDeleteCompleted, hasActive, onOpen, onPlan, onEdit: setEditing, onReview: setReviewing }

  return (
    <div className="sprint-list">
      {!sprints.length && (
        <div className="section-card epic-empty">
          No sprints yet.{canManage ? ' Use + New Sprint to create the first one.' : ' They show here once one is created.'}
        </div>
      )}
      {[['Active', active], ['Planned', planned], ['Completed', completed]].map(([label, list]) => list.length > 0 && (
        <section key={label} className="section-card sprint-list-group">
          <div className="backlog-group-head">{label} <span className="epic-filter-count">{list.length}</span></div>
          {list.map(s => <Row key={s.id} sprint={s} {...rowProps} />)}
        </section>
      ))}
      {editing && <SprintFormModal slug={slug} sprint={editing} onClose={() => setEditing(null)} />}
      {reviewing && <SprintReviewModal slug={slug} sprint={reviewing} canEdit={canManage} onClose={() => setReviewing(null)} />}
    </div>
  )
}
