import { useEffect, useState } from 'react'
import type { SimApp } from '@shared/sim'
import { SimNoteCard, useSeconds } from './SimNoteCard'
import type { SimBanner } from './useSimHome'

/** The time, and one timer per minute while it is shown. */
function useMinute(on: boolean): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (!on) return
    let timer: ReturnType<typeof setTimeout>
    const tick = (): void => {
      setNow(new Date())
      timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50)
    }
    tick()
    return () => clearTimeout(timer)
  }, [on])
  return now
}

export function SimAppIcon({ app }: { app: SimApp }) {
  return app.icon ? <img src={app.icon} alt="" draggable={false} /> : <span className="simhome__letter">{app.name.slice(0, 1).toUpperCase()}</span>
}

export function SimHomeScreen(props: {
  apps: SimApp[]
  running: ReadonlySet<string>
  /** How many notifications each app has, by id. */
  counts: ReadonlyMap<string, number>
  /** Why no app can be started, or undefined. */
  problem?: string
  loading: boolean
  visible: boolean
  adding: boolean
  onOpen: (app: SimApp) => void
  onAdd: () => void
  onMenu: (app: SimApp, x: number, y: number) => void
}) {
  const now = useMinute(props.visible)
  return (
    <div className="simhome">
      <div className="simhome__clock">
        <div className="simhome__time">{now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
        <div className="simhome__date">{now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</div>
      </div>
      {props.problem && <div className="simhome__problem">{props.problem}</div>}
      <div className="simhome__apps">
        {props.apps.map((app) => {
          const up = props.running.has(app.udid)
          const count = props.counts.get(app.udid) ?? 0
          return (
            <button
              key={app.udid}
              className="simhome__app"
              title={`${app.name}${up ? ' (running)' : ''}`}
              onClick={() => props.onOpen(app)}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                props.onMenu(app, e.clientX, e.clientY)
              }}
            >
              <span className="simhome__tile">
                <span className="simhome__icon"><SimAppIcon app={app} /></span>
                {count > 0 && <span className="simhome__badge" aria-label={`${count} notifications`}>{count > 9 ? '9+' : count}</span>}
              </span>
              <span className="simhome__name">{app.name}</span>
              <span className={`simhome__dot${up ? ' on' : ''}`} aria-hidden />
            </button>
          )
        })}
        {!props.loading && (
          <button className="simhome__app" title="Add an APK to this home screen" disabled={props.adding || !!props.problem} onClick={props.onAdd}>
            <span className="simhome__icon simhome__icon--add">+</span>
            <span className="simhome__name">Add APK</span>
            <span className="simhome__dot" aria-hidden />
          </button>
        )}
      </div>
    </div>
  )
}

export function SimBanners(props: {
  banners: SimBanner[]
  style: React.CSSProperties
  onOpen: (b: SimBanner) => void
  onAction: (b: SimBanner, index: number) => void
  onHide: (id: number) => void
}) {
  const now = useSeconds(props.banners.length > 0)
  if (!props.banners.length) return null
  return (
    <div className="simbanners nodrag" style={props.style} role="status" aria-live="polite">
      {props.banners.map((b) => (
        <SimNoteCard key={b.id} headsUp app={b.app} note={b.note} now={now} onOpen={() => props.onOpen(b)} onAction={(i) => props.onAction(b, i)} onDismiss={() => props.onHide(b.id)} />
      ))}
    </div>
  )
}
