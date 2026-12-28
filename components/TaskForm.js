import { useState, useRef, useId } from 'react'
import PointsSelect from './PointsSelect'
import { statusBlockedFor } from '../lib/roles'
import { needsPoints, hasPoints, POINTS_NEEDED, POINTS_KEEP } from '../lib/story-points'
import { statusOptions, isSubtaskStatus, subtaskStatus } from '../lib/subtask-status'
import { hoursProblem, hasHours, HOURS_KEEP, MAX_HOURS } from '../lib/subtask-hours'
import AssigneeInput from './AssigneeInput'
import AutoTextarea from './AutoTextarea'
import SubmitButton from './SubmitButton'
import { makeAcceptanceItem, MAX_ACCEPTANCE_TEXT, MAX_ACCEPTANCE_ITEMS } from '../lib/task-acceptance'
import { USER_STORY_PARTS, MAX_USER_STORY_TEXT, blankUserStory } from '../lib/user-story'
import EpicPicker from './EpicPicker'

export function blankForm() {
  return { title: '', description: '', status: 'todo', priority: 'medium', category: '', epicIds: [], assignees: [], assignedBy: '', startDate: '', dueDate: '', numberOverride: '', points: '', hours: '', labelIds: [], userStory: blankUserStory(), acceptance: [] }
}

// The one task composer/editor. The list, the board and the board's modals all
// mount this, so "Add Task" asks for exactly the same fields wherever it is
// opened from.
//
// `quickAdd` collapses everything but the title behind a "More options" toggle — the
// common case is a title and Enter. `allowAddAnother` keeps the form open and cleared
// after a save so several sub-tasks can be typed in a row.
// `isSubtask`: the task is (or will be) a sub-task, so status offers the three
// sub-task states instead of the board columns (lib/subtask-status.js). `isNew`: the
// form creates one — an off-scale status inherited from the parent is snapped onto
// the three rather than offered as an "(old)" choice.
export default function TaskForm({ initial, onSave, onCancel, label, assignees = [], showCreator = false, currentUser = null, quickAdd = false, allowAddAnother = false, columns = [], categories = [], inheritedCategory = '', labels = [], titlePlaceholder, epics = [], showEpic = false, isSubtask = false, isNew = false, editing = false }) {
  // Captured once: the legacy status the task arrived with, so it can stay selectable.
  const [arrivedStatus] = useState(() => (isNew ? null : initial?.status))
  function makeInitial() {
    let base = initial || blankForm()
    // A new sub-task starts in one of its three states, whatever column it came from.
    if (isSubtask && isNew && base.status && !isSubtaskStatus(base.status)) base = { ...base, status: subtaskStatus(base.status) }
    // Auto-attribute the creator from the logged-in user; no manual entry.
    if (showCreator && !base.assignedBy && currentUser?.name) return { ...base, assignedBy: currentUser.name }
    return base
  }
  const [form, setForm] = useState(makeInitial)
  // What the story fields held when the form opened. An edit that leaves them alone
  // must not send them: a stale acceptance list would undo a tick someone made since.
  const [storyAtOpen] = useState(() => JSON.stringify([initial?.userStory || null, initial?.acceptance || []]))
  const [newAc, setNewAc] = useState('')
  const descId = useId()
  const [descExpanded, setDescExpanded] = useState(false)
  const [descOverflow, setDescOverflow] = useState(false)
  const [expanded, setExpanded] = useState(!quickAdd)
  const [addAnother, setAddAnother] = useState(false)
  const titleRef = useRef(null)
  const f = (k) => e => setForm(p => ({ ...p, [k]: e.target.value }))
  // Text typed in the assignee box but not yet turned into a token. Held in a ref
  // (not state) so it's always current at save time without a blur→re-render race.
  const pendingAssignee = useRef('')
  const [pointsError, setPointsError] = useState('')
  const [hoursError, setHoursError] = useState('')
  const hoursRef = useRef(null)

  // onSave only enqueues now, so there is no response to await. SubmitButton owns the
  // busy state and the double-click guard.
  const formLabels = Array.isArray(form.labelIds) ? form.labelIds : []

  function toggleLabel(id) {
    setForm(p => {
      const ids = Array.isArray(p.labelIds) ? p.labelIds : []
      return { ...p, labelIds: ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id] }
    })
  }

  const labelPicker = labels.length > 0 ? (
    <div className="task-form-labels" role="group" aria-label="Team">
      <span className="task-form-labels-title">
        Team <span className="task-form-optional">(optional)</span>
      </span>
      <div className="task-form-labels-chips">
        {labels.map(l => {
          const on = formLabels.includes(l.id)
          return (
            <button
              key={l.id}
              type="button"
              aria-pressed={on}
              className="kanban-label-chip kanban-label-chip--toggle"
              style={{ background: on ? l.color : 'transparent', color: on ? '#fff' : l.color, borderColor: l.color }}
              onClick={() => toggleLabel(l.id)}
            >{on ? '✓ ' : ''}{l.name}</button>
          )
        })}
      </div>
    </div>
  ) : null

  function submit() {
    if (!form.title.trim()) return
    // A story needs points before it moves past To do (lib/story-points.js) — judged on
    // a new story, when an edit (`editing`) changes the status, or when it would clear
    // the points of a started story.
    const statusChanged = !editing || form.status !== initial?.status
    const pointsCleared = editing && hasPoints(initial) && !hasPoints(form)
    if (!isSubtask && (statusChanged || pointsCleared) && needsPoints(form.status, { parentId: null, points: form.points })) {
      setPointsError(statusChanged ? POINTS_NEEDED : POINTS_KEEP)
      return
    }
    setPointsError('')
    // Every sub-task needs hours (lib/subtask-hours.js). One finished before the rule can
    // still be edited without them.
    if (isSubtask) {
      const problem = hoursProblem(form.hours)
      const blank = String(form.hours ?? '').trim() === ''
      const oldClosed = blank && editing && !hasHours(initial) && form.status === initial?.status && ['done', 'obsolete'].includes(form.status)
      if (problem && !oldClosed) {
        setHoursError(blank && editing && hasHours(initial) ? HOURS_KEEP : problem)
        hoursRef.current?.focus()
        return
      }
    }
    setHoursError('')
    // Typed-but-not-picked text counts only when it is exactly a person's name —
    // only people in the task manager can be assigned (lib/assignee-check.js).
    const typed = pendingAssignee.current.trim().toLowerCase()
    const pending = typed ? (assignees || []).find(o => o.name.toLowerCase() === typed)?.name : ''
    const cur = Array.isArray(form.assignees) ? form.assignees : []
    const assigneesFinal = pending && !cur.includes(pending) ? [...cur, pending] : cur
    const keepOpen = allowAddAnother && addAnother
    const out = { ...form, assignees: assigneesFinal }
    const pendingAc = newAc.trim()
    if (!isSubtask && pendingAc) out.acceptance = [...(form.acceptance || []), makeAcceptanceItem(pendingAc, currentUser?.name || null)]
    if (isSubtask || JSON.stringify([out.userStory || null, out.acceptance || []]) === storyAtOpen) {
      delete out.userStory
      delete out.acceptance
    }
    onSave(out, { keepOpen })
    setNewAc('')
    if (!keepOpen) return
    // Keep the inherited defaults (status, priority, assignees, dates); clear what is
    // unique to the task just added.
    setForm(p => ({ ...p, title: '', description: '', numberOverride: '', hours: '', userStory: blankUserStory(), acceptance: [] }))
    pendingAssignee.current = ''
    requestAnimationFrame(() => titleRef.current?.focus())
  }

  function onFormKeyDown(e) {
    if (e.key === 'Escape') { e.stopPropagation(); onCancel?.() }
  }
  // Enter adds a line in the description; Cmd/Ctrl+Enter saves like the button.
  function onDescKeyDown(e) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent?.isComposing && form.title.trim()) { e.preventDefault(); submit() }
  }
  function onTitleKeyDown(e) {
    if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); submit() }
  }

  const addAnotherBox = allowAddAnother ? (
    <label className="task-quick-another" title="Keep this form open after adding">
      <input type="checkbox" checked={addAnother} onChange={e => setAddAnother(e.target.checked)} />
      Add another
    </label>
  ) : null

  // Stories only: the user-story statement and the acceptance criteria — what has to
  // be true before the story is done. Sub-tasks are how a story gets built, not
  // separate contracts, so they get neither.
  const story = { ...blankUserStory(), ...(form.userStory || {}) }
  const acItems = Array.isArray(form.acceptance) ? form.acceptance : []
  function setStoryPart(key, value) {
    setForm(p => ({ ...p, userStory: { ...blankUserStory(), ...(p.userStory || {}), [key]: value } }))
  }
  function addAc() {
    const text = newAc.trim()
    if (!text || acItems.length >= MAX_ACCEPTANCE_ITEMS) return
    setForm(p => ({ ...p, acceptance: [...(p.acceptance || []), makeAcceptanceItem(text, currentUser?.name || null)] }))
    setNewAc('')
  }
  function editAc(id, text) {
    setForm(p => ({ ...p, acceptance: (p.acceptance || []).map(i => (i.id === id ? { ...i, text } : i)) }))
  }
  function removeAc(id) {
    setForm(p => ({ ...p, acceptance: (p.acceptance || []).filter(i => i.id !== id) }))
  }
  const storyFields = (
    <div className="task-form-story">
      <div className="task-form-story-block">
        <span className="task-form-labels-title">User story</span>
        <div className="task-form-story-parts">
          {USER_STORY_PARTS.map(part => (
            <label key={part.key} className="task-form-story-part">
              <span className="task-form-story-lead">{part.label}</span>
              <input
                className="form-input"
                placeholder={part.placeholder}
                value={story[part.key]}
                maxLength={MAX_USER_STORY_TEXT}
                onChange={e => setStoryPart(part.key, e.target.value)}
              />
            </label>
          ))}
        </div>
      </div>
      <div className="task-form-story-block">
        <span className="task-form-labels-title">
          Acceptance criteria{acItems.length > 0 ? ` (${acItems.length})` : ''}
        </span>
        {acItems.length > 0 && (
          <ol className="task-form-ac-list">
            {acItems.map(item => (
              <li key={item.id} className={`task-form-ac-row${item.done ? ' is-done' : ''}`}>
                <input
                  className="form-input"
                  value={item.text}
                  maxLength={MAX_ACCEPTANCE_TEXT}
                  onChange={e => editAc(item.id, e.target.value)}
                  aria-label="Acceptance criterion"
                  title={item.done ? `Met${item.doneBy ? ` by ${item.doneBy}` : ''}` : undefined}
                />
                <button type="button" className="task-check-remove" onClick={() => removeAc(item.id)} title="Remove criterion" aria-label="Remove criterion">✕</button>
              </li>
            ))}
          </ol>
        )}
        <div className="task-check-add">
          <input
            className="form-input"
            placeholder={acItems.length ? 'Add another criterion — Enter to add' : 'Given… when… then… — Enter to add, one condition each'}
            aria-label="New acceptance criterion"
            value={newAc}
            maxLength={MAX_ACCEPTANCE_TEXT}
            onChange={e => setNewAc(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); addAc() } }}
          />
          <button
            type="button"
            className="btn-ghost task-check-add-btn"
            onClick={addAc}
            disabled={!newAc.trim() || acItems.length >= MAX_ACCEPTANCE_ITEMS}
          >Add</button>
        </div>
      </div>
    </div>
  )

  // Every field carries a visible label (the same small caps as Description), so a
  // select showing "Medium" or a blank date still says what it is.
  const statusChoices = statusOptions(columns, isSubtask ? { parentId: true, status: arrivedStatus } : { status: initial?.status }, statusBlockedFor(currentUser))
  // Sub-tasks only, required. Quick add keeps it beside the title, never folded away.
  const hoursInput = isSubtask ? (
    <input
      ref={hoursRef}
      className={`form-input${quickAdd ? ' task-quick-hours' : ''}`}
      type="number"
      inputMode="decimal"
      min="0"
      max={MAX_HOURS}
      step="any"
      placeholder={quickAdd ? 'Hours *' : 'e.g. 2.5'}
      aria-label="Hours"
      title="How long this sub-task takes — required (0.5 = 30 minutes)"
      value={form.hours ?? ''}
      onChange={e => { setHoursError(''); f('hours')(e) }}
      onKeyDown={onTitleKeyDown}
      required
      aria-required="true"
      aria-invalid={hoursError ? true : undefined}
    />
  ) : null
  const formError = pointsError || hoursError

  const advanced = (
    <>
      <div className="task-form-desc">
        <div className="task-form-desc-head">
          <span className="task-form-labels-title" id={descId}>Description</span>
          {(descOverflow || descExpanded) && (
            <button type="button" className="task-form-desc-toggle" onClick={() => setDescExpanded(v => !v)} aria-expanded={descExpanded}>
              {descExpanded ? 'Collapse' : 'Expand — show all'}
            </button>
          )}
        </div>
        <AutoTextarea
          className="form-input task-desc-input"
          aria-labelledby={descId}
          placeholder="What needs doing and why — context, steps, links (optional)"
          value={form.description}
          onChange={f('description')}
          onKeyDown={onDescKeyDown}
          minRows={4}
          maxHeight={0.55}
          expanded={descExpanded}
          onOverflow={setDescOverflow}
        />
        <span className="task-form-desc-hint">Drag the corner to resize · links become clickable on the card · ⌘/Ctrl+Enter to save</span>
      </div>
      <div className="task-form-grid">
        <label className="task-form-date">
          <span className="task-form-date-label">Status</span>
          <select className="form-input" value={form.status} onChange={e => { setPointsError(''); f('status')(e) }}>
            {statusChoices.map(c => <option key={c.status} value={c.status}>{c.label}</option>)}
          </select>
        </label>
        <label className="task-form-date">
          <span className="task-form-date-label">Priority</span>
          <select className="form-input" value={form.priority} onChange={f('priority')}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </select>
        </label>
        {isSubtask && !quickAdd && (
          <label className="task-form-date">
            <span className="task-form-date-label">Hours <span className="task-form-req" aria-hidden="true">*</span></span>
            {hoursInput}
          </label>
        )}
        {/* Optional. Left blank the task counts as 1 in velocity and burndown, so a
            team that does not estimate loses nothing by ignoring this. */}
        <label className="task-form-date">
          <span className="task-form-date-label">Points</span>
          <PointsSelect
            className="form-input"
            title="Story points, Fibonacci scale — needed before a story moves past To do"
            value={form.points}
            onChange={e => { setPointsError(''); f('points')(e) }}
            aria-invalid={pointsError ? true : undefined}
          />
        </label>
        {categories.length > 0 && (
          // Blank is not "no category" but "inherit from the nearest ancestor" —
          // spelling that out here is cheaper than explaining it after the fact.
          <label className="task-form-date">
            <span className="task-form-date-label">Category</span>
            <select className="form-input" value={form.category || ''} onChange={f('category')}>
              <option value="">
                {inheritedCategory
                  ? `Inherit — ${categories.find(c => c.id === inheritedCategory)?.name || inheritedCategory}`
                  : 'No category'}
              </option>
              {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
      </div>
      <AssigneeInput
        value={form.assignees}
        options={assignees}
        onChange={next => setForm(p => ({ ...p, assignees: next }))}
        onQueryChange={v => { pendingAssignee.current = v }}
      />
      {showCreator && (
        form.assignedBy
          ? <div className="task-form-hint">Assigned by <strong>{form.assignedBy}</strong></div>
          : <input className="form-input" placeholder="Your name (added by)" aria-label="Added by" value={form.assignedBy || ''} onChange={f('assignedBy')} />
      )}
      <div className="task-form-grid">
        <label className="task-form-date">
          <span className="task-form-date-label">Start</span>
          <input className="form-input" type="date" value={form.startDate} onChange={f('startDate')} />
        </label>
        <label className="task-form-date">
          <span className="task-form-date-label">Due</span>
          <input className="form-input" type="date" value={form.dueDate} onChange={f('dueDate')} />
        </label>
        {/* Quick add has no title row, so the number sits with the dates. */}
        {quickAdd && (
          <label className="task-form-date task-form-num">
            <span className="task-form-date-label">Number <span className="task-form-optional">(optional)</span></span>
            <input className="form-input task-num-input" placeholder="Auto, e.g. 1.2.3" value={form.numberOverride} onChange={f('numberOverride')} title="Custom number (leave blank for auto)" />
          </label>
        )}
      </div>
      {labelPicker}
      {/* Stories only — a sub-task is in its story's epics, so the caller passes
          showEpic just for a root create/edit. A story may be in several epics. */}
      {showEpic && epics.length > 0 && (
        <EpicPicker epics={epics} value={form.epicIds} onChange={next => setForm(p => ({ ...p, epicIds: next }))} />
      )}
      {!isSubtask && storyFields}
      {!quickAdd && (
        <div className="task-form-actions">
          {formError && <span className="task-form-error" role="alert">{formError}</span>}
          {addAnotherBox}
          <button className="btn-ghost" type="button" onClick={onCancel}>Cancel</button>
          <SubmitButton className="btn-primary" onClick={submit} disabled={!form.title.trim()} title={form.title.trim() ? undefined : 'Add a title first'}>
            {label || 'Save'}
          </SubmitButton>
        </div>
      )}
    </>
  )

  // The title's placeholder says what to type; the label says it is required.
  const titleHint = (titlePlaceholder || 'Task title').replace(/\s*\*\s*$/, '')

  if (!quickAdd) {
    return (
      <div className="task-form" onKeyDown={onFormKeyDown}>
        <div className="task-form-title-row">
          <label className="task-form-date">
            <span className="task-form-date-label">Title <span className="task-form-req" aria-hidden="true">*</span></span>
            <input ref={titleRef} className="form-input" placeholder={titleHint} value={form.title} onChange={f('title')} onKeyDown={onTitleKeyDown} autoFocus required aria-required="true" />
          </label>
          <label className="task-form-date task-form-num">
            <span className="task-form-date-label">Number <span className="task-form-optional">(optional)</span></span>
            <input className="form-input task-num-input" placeholder="Auto, e.g. 1.2.3" value={form.numberOverride} onChange={f('numberOverride')} title="Custom number (leave blank for auto)" />
          </label>
        </div>
        {advanced}
      </div>
    )
  }

  return (
    <div className="task-form task-form--quick" onKeyDown={onFormKeyDown}>
      <div className="task-quick-row">
        <span className="task-quick-arrow" aria-hidden="true">↳</span>
        <input
          ref={titleRef}
          className="form-input task-quick-input"
          placeholder={titlePlaceholder || 'Sub-task title…'}
          aria-label="Title"
          value={form.title}
          onChange={f('title')}
          onKeyDown={onTitleKeyDown}
          autoFocus
          required
        />
        {hoursInput}
        <SubmitButton className="btn-primary task-quick-submit" onClick={submit} disabled={!form.title.trim()}>
          {label || 'Add'}
        </SubmitButton>
        <button className="btn-ghost task-quick-close" type="button" onClick={onCancel} title="Cancel (Esc)">✕</button>
      </div>
      {formError && <div className="task-form-error" role="alert">{formError}</div>}
      {expanded && <div className="task-quick-advanced">{advanced}</div>}
      <div className="task-quick-footer">
        <button className="task-quick-toggle" type="button" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
          {expanded ? '⌃ Fewer options' : '⌄ More options'}
        </button>
        {addAnotherBox}
        <span className="task-quick-hint">Enter to add · Esc to close</span>
      </div>
    </div>
  )
}
