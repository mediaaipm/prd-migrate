import { useRef } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from './ui/dropdown-menu'

// A "⋯" button with a small menu — where secondary actions go so they stop competing
// with the page's main ones. Items: [{ label, onClick, danger?, hidden? }]. Renders
// nothing when every item is hidden. Danger items are pushed below a separator.
// `text` shows a labelled button instead of the ⋯.
export default function MoreMenu({ items, label = 'More actions', align = 'right', text }) {
  const picked = useRef(false)
  const visible = (items || []).filter(i => i && !i.hidden)
  if (!visible.length) return null
  const safe = visible.filter(i => !i.danger)
  const danger = visible.filter(i => i.danger)
  // After picking an item, don't pull focus back to the ⋯ button: the item usually
  // opens a dialog, and Radix's close-focus would land after it mounted and steal
  // focus from its first field. Esc / click-away still return focus to the button.
  const pick = item => { picked.current = true; item.onClick() }

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        {text ? <button type="button" className="btn-ghost" title={label}>{text}</button> : (
          <Button variant="ghost" size="icon-sm" aria-label={label} title={label}>
            <MoreHorizontal />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align === 'left' ? 'start' : 'end'}
        className="min-w-44"
        onCloseAutoFocus={e => { if (picked.current) { picked.current = false; e.preventDefault() } }}
      >
        {safe.map(item => (
          <DropdownMenuItem key={item.label} onSelect={() => pick(item)}>{item.label}</DropdownMenuItem>
        ))}
        {safe.length > 0 && danger.length > 0 && <DropdownMenuSeparator />}
        {danger.map(item => (
          <DropdownMenuItem key={item.label} variant="destructive" onSelect={() => pick(item)}>{item.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
