import { useRef } from 'react'
import type { LucideIcon } from 'lucide-react'

export function WorkbenchTabs<Id extends string>({ label, idPrefix, panelId, tabs, active, select }: {
  label: string
  idPrefix: string
  panelId: string
  tabs: readonly { id: Id; label: string; Icon: LucideIcon }[]
  active: Id
  select: (id: Id) => void
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  return <div className="tabs" role="tablist" aria-label={label}>
    {tabs.map(({ id, label, Icon }, index) => <button key={id} type="button" id={`${idPrefix}-${id}`} role="tab"
      ref={(element) => { buttons.current[index] = element }} aria-selected={id === active} aria-controls={panelId}
      tabIndex={id === active ? 0 : -1} onClick={() => { if (id !== active) select(id) }}
      onKeyDown={(event) => {
        let next: number
        switch (event.key) {
          case 'ArrowRight': next = (index + 1) % tabs.length; break
          case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break
          case 'Home': next = 0; break
          case 'End': next = tabs.length - 1; break
          default: return
        }
        event.preventDefault()
        buttons.current[next]?.focus()
        if (tabs[next].id !== active) select(tabs[next].id)
      }}>
      <Icon size={16} aria-hidden="true" />{label}
    </button>)}
  </div>
}
