import { PERMISSION_GROUPS, PERMISSION_LABELS } from '../lib/permissions'

// Shared permission chip grid — used by the role-policy page, the group editor and
// the per-user access editor so all three stay in step with PERMISSION_GROUPS.
export default function PermissionGrid({ selected, onToggle, disabled = false, ceiling = null }) {
  return (
    <div className={`perm-grid${disabled ? ' is-disabled' : ''}`}>
      {PERMISSION_GROUPS.map(group => (
        <div key={group.label} role="group" aria-label={group.label}>
          <div className="perm-group-label" aria-hidden="true">{group.label}</div>
          <div className="perm-chips">
            {group.perms.map(perm => {
              const active = selected.includes(perm)
              // A perm outside the role-policy ceiling can be selected but will not
              // take effect — flag it rather than hiding it.
              const capped = ceiling && !ceiling.includes(perm)
              return (
                <button
                  key={perm}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  onClick={() => !disabled && onToggle(perm)}
                  title={capped ? 'Not granted to this role by the access-control policy — has no effect until you add it there.' : perm}
                  className={`perm-chip${active ? ' is-on' : ''}${capped && active ? ' is-capped' : ''}`}
                >
                  {active ? '✓ ' : ''}{PERMISSION_LABELS[perm]}
                  {capped && active && <span className="visually-hidden"> (no effect: not in the role policy)</span>}
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

// Project visibility picker. `value` is null for "every project" or an array of
// slugs. Mirrors the assignedProjects encoding in lib/user-access.js.
export function ProjectPicker({ projects, value, onChange, disabled = false }) {
  const all = projects.map(p => p.slug)
  const effective = value === null ? all : (value || [])
  return (
    <div className={`perm-grid${disabled ? ' is-disabled' : ''}`} role="group" aria-label="Project access">
      <div className="perm-picker-head">
        <div className="perm-group-label" aria-hidden="true">Project access</div>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={value === null}
          onClick={() => onChange(null)}
          className={`perm-chip perm-chip--sm${value === null ? ' is-on' : ''}`}
        >
          All projects
        </button>
      </div>
      <div className="perm-chips">
        {projects.map(p => {
          const active = effective.includes(p.slug)
          return (
            <button
              key={p.slug}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => {
                if (disabled) return
                // Un-ticking one project while on "all" pins the rest as an explicit list.
                const base = value === null ? all : effective
                onChange(active ? base.filter(s => s !== p.slug) : [...base, p.slug])
              }}
              className={`perm-chip${active ? ' is-on' : ''}`}
            >
              {active ? '✓ ' : ''}{p.name}
            </button>
          )
        })}
      </div>
    </div>
  )
}
