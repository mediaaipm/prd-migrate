import { GitBranch, ChevronDown, Check } from 'lucide-react'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from './ui/dropdown-menu'

// Which version's task list the Tasks page shows. One button (the current version, with
// a "Latest" tag) that opens the app's dropdown menu — not a native <select>, which
// looked foreign next to the page's other controls. Styles: .version-switch* in
// globals.css; the menu itself is components/ui/dropdown-menu.
//
// versions: [{ version }], newest first or not — shown as given.
export default function VersionSwitcher({ versions, value, latest, onChange }) {
  const current = value || latest
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" className="version-switch" aria-label={`Version ${current}. Change version`}>
          <GitBranch className="version-switch-icon" aria-hidden="true" />
          <span className="version-switch-label">Version</span>
          <span className="version-switch-value">v{current}</span>
          {current === latest && <span className="version-switch-tag">Latest</span>}
          <ChevronDown className="version-switch-chevron" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56 max-h-80 overflow-y-auto">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">Task list version</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {versions.map(v => (
          <DropdownMenuItem key={v.version} onSelect={() => { if (v.version !== current) onChange(v.version) }} className="gap-2">
            <Check className={`size-4 ${v.version === current ? 'opacity-100' : 'opacity-0'}`} aria-hidden="true" />
            <span className="font-medium tabular-nums">v{v.version}</span>
            {v.version === latest && <span className="version-menu-tag ml-auto">Latest</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
