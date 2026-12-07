// Pick a story's epics — a story may be in several (lib/epic-ids.js). Toggle chips in
// each epic's colour, the same pattern as the label picker in TaskForm. An epic id in
// `value` that no longer exists is kept (the server drops it only on a real change).
export default function EpicPicker({ epics, value, onChange, title = 'Epics' }) {
  const on = Array.isArray(value) ? value : []
  if (!epics || !epics.length) return null
  const toggle = id => onChange(on.includes(id) ? on.filter(x => x !== id) : [...on, id])
  return (
    <div className="task-form-labels epic-picker" role="group" aria-label={title}>
      <span className="task-form-labels-title">{title}</span>
      <div className="task-form-labels-chips">
        {epics.map(e => {
          const sel = on.includes(e.id)
          return (
            <button
              key={e.id}
              type="button"
              aria-pressed={sel}
              className="kanban-label-chip kanban-label-chip--toggle"
              style={{ background: sel ? e.color : 'transparent', color: sel ? '#fff' : e.color, borderColor: e.color }}
              onClick={() => toggle(e.id)}
            >{sel ? '✓ ' : ''}{e.name}</button>
          )
        })}
      </div>
    </div>
  )
}
