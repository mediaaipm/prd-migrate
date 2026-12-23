import { Check, ChevronDown } from 'lucide-react'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel } from './ui/dropdown-menu'

// A story's epics as a compact dropdown for list rows (Backlog) — a story may be in
// several epics (lib/epic-ids.js). Each item toggles one epic; the menu stays open so
// several can be ticked in a row. The full-size picker for forms is EpicPicker.js.
export default function EpicMenu({ epics, value, onToggle, disabled = false, className = 'form-input backlog-epic-select' }) {
  const on = (Array.isArray(value) ? value : []).filter(id => epics.some(e => e.id === id))
  const first = epics.find(e => e.id === on[0])
  const label = !on.length ? 'No epic' : on.length === 1 ? first.name : `${first.name} +${on.length - 1}`
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" className={`${className} epic-menu-trigger`} disabled={disabled} title={on.length ? `Epics: ${on.map(id => epics.find(e => e.id === id)?.name).join(', ')}` : 'Epics'}>
          <span className="epic-menu-label">{label}</span>
          <ChevronDown className="epic-menu-caret" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48 max-h-80 overflow-y-auto">
        <DropdownMenuLabel>Epics</DropdownMenuLabel>
        {epics.map(e => {
          const sel = on.includes(e.id)
          return (
            <DropdownMenuItem key={e.id} onSelect={ev => { ev.preventDefault(); onToggle(e.id, !sel) }}>
              <span className="epic-menu-dot" style={{ '--status-color': e.color }} />
              <span className="flex-1">{e.name}</span>
              {sel && <Check aria-label="In this epic" />}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
