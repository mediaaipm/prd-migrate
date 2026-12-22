import { useState } from 'react'
import { addStoriesToSprint, removeStoriesFromSprint } from '../lib/sprints'

// Pick the open sprint a story is in: none, or any planned/active sprint. Choosing
// another sprint moves it there (addStories takes it out of the old one); "Not in a
// sprint" removes it. `index` is useSprintIndex(slug). Needs project:update or sprint:plan — the
// server refuses otherwise, and callers only render this when index.canPlan.
export default function SprintSelect({ slug, storyId, index, className = 'form-input', onDone }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = index.byStory[storyId] || null
  const open = (index.sprints || []).filter(s => s.status !== 'completed')

  async function pick(id) {
    if ((current?.id || '') === id) return
    setBusy(true); setError('')
    try {
      if (id) await addStoriesToSprint(slug, id, [storyId])
      else if (current) await removeStoriesFromSprint(slug, current.id, [storyId])
      onDone?.(id || null)
    } catch (e) {
      setError(e.message || 'Could not change the sprint.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="sprint-select">
      <select className={className} value={current?.id || ''} disabled={busy} onChange={e => pick(e.target.value)} aria-label="Sprint">
        <option value="">Not in a sprint</option>
        {open.map(s => <option key={s.id} value={s.id}>{s.name}{s.status === 'active' ? ' (active)' : ''}</option>)}
      </select>
      {error && <span className="sprint-select-error" role="alert">{error}</span>}
    </span>
  )
}
