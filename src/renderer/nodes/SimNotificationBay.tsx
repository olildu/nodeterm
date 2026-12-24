import type { BayItem } from '../lib/simHome'
import { SimNoteCard, useSeconds } from './SimNoteCard'

/** Every app's notifications over the phone, as Android's shade. A press beside them closes it. */
export function SimNotificationBay(props: {
  items: BayItem[]
  style: React.CSSProperties
  onOpen: (item: BayItem) => void
  onAction: (item: BayItem, index: number) => void
  onDismiss: (items: BayItem[]) => void
  onClose: () => void
}) {
  const now = useSeconds(true)
  const clearable = props.items.filter((i) => !i.note.ongoing)
  const day = new Date(now)
  return (
    <div className="simbay nodrag nowheel" style={props.style} role="dialog" aria-label="Notifications" onClick={props.onClose}>
      <div className="simbay__clock">
        <span>{day.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
        <small>{day.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</small>
      </div>
      {props.items.length === 0 && <div className="simbay__empty">No notifications</div>}
      {props.items.map((item) => (
        <SimNoteCard
          key={`${item.app.udid} ${item.note.key}`}
          app={item.app}
          note={item.note}
          now={now}
          onOpen={() => props.onOpen(item)}
          onAction={(i) => props.onAction(item, i)}
          onDismiss={item.note.ongoing ? undefined : () => props.onDismiss([item])}
        />
      ))}
      {clearable.length > 0 && (
        <button className="simbay__clear" onClick={(e) => { e.stopPropagation(); props.onDismiss(clearable) }}>Clear all</button>
      )}
    </div>
  )
}
