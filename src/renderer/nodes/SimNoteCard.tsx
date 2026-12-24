import { useEffect, useRef, useState } from 'react'
import type { SimApp } from '@shared/sim'
import type { SimNotification } from '@shared/simNotifications'
import { ageOf, timerText } from '../lib/simHome'
import { SimAppIcon } from './SimHomeScreen'

/** Now, to the second, while something on screen counts. */
export function useSeconds(on: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [on])
  return now
}

function Progress({ note }: { note: SimNotification }) {
  const value = note.progress
  if (value === undefined) return null
  if (value < 0) return <span className="simnote__bar simnote__bar--busy" role="progressbar" aria-label="Working"><i /></span>
  const percent = `${value * 100}%`
  return (
    <span className="simnote__bar" role="progressbar" aria-valuenow={Math.round(value * 100)}>
      {note.segments ? (
        <>
          {[0, 1].map((filled) => (
            <span key={filled} className={`simnote__segments${filled ? ' on' : ''}`} style={filled ? { clipPath: `inset(0 ${100 - value * 100}% 0 0)` } : undefined}>
              {note.segments!.map((s, i) => <i key={i} style={{ flexGrow: s.share, background: s.color }} />)}
            </span>
          ))}
          {note.points?.map((p, i) => <b key={i} style={{ left: `${p.at * 100}%`, background: p.color }} />)}
          <em style={{ left: percent }} />
        </>
      ) : (
        <i style={{ width: percent }} />
      )}
    </span>
  )
}

/**
 * One notification, drawn as Android draws it: from its parts, or as the picture the app made of its own layout.
 * It is dragged sideways to dismiss it, as on a phone; an ongoing one springs back.
 */
export function SimNoteCard(props: {
  app: SimApp
  note: SimNotification
  now: number
  /** A banner: small, and with the app's banner layout. */
  headsUp?: boolean
  onOpen: () => void
  onAction: (index: number) => void
  /** Missing: it cannot be taken away. */
  onDismiss?: () => void
}) {
  const { app, note, now, headsUp, onDismiss } = props
  const [open, setOpen] = useState(!headsUp && (note.ongoing || note.progress !== undefined || !!note.picture))
  const [pull, setPull] = useState(0)
  const start = useRef<{ x: number; scale: number; width: number } | null>(null)
  const moved = useRef(false)
  const card = headsUp ? note.headsUpCard ?? note.card : note.card
  const long = note.bigText && note.bigText !== note.text ? note.bigText : undefined
  const more = !headsUp && !card && !!(long || note.picture)
  const image = card || (open && note.picture) ? undefined : note.largeIcon ?? note.picture
  const act = (run: () => void) => (e: React.MouseEvent): void => {
    e.stopPropagation()
    if (!moved.current) run()
  }
  return (
    <div
      className={`simnote${note.night ? ' simnote--night' : ''}${pull ? ' simnote--pulled' : ''}`}
      style={{ ...(note.color ? { '--note-color': note.color } : {}), ...(pull ? { transform: `translateX(${pull}px)`, opacity: 1 - Math.min(0.7, Math.abs(pull) / 400) } : {}) } as React.CSSProperties}
      onClick={act(props.onOpen)}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const el = e.currentTarget
        moved.current = false
        // The canvas may be zoomed: screen pixels per card pixel.
        start.current = { x: e.clientX, scale: el.getBoundingClientRect().width / el.offsetWidth || 1, width: el.offsetWidth }
      }}
      onPointerMove={(e) => {
        const s = start.current
        if (!s) return
        const dx = (e.clientX - s.x) / s.scale
        if (!moved.current && Math.abs(dx) < 6) return
        if (!moved.current) e.currentTarget.setPointerCapture(e.pointerId)
        moved.current = true
        setPull(onDismiss ? dx : dx / 6)
      }}
      onPointerUp={() => {
        const s = start.current
        start.current = null
        if (s && onDismiss && Math.abs(pull) > s.width / 3) onDismiss()
        setPull(0)
      }}
      onPointerCancel={() => {
        start.current = null
        setPull(0)
      }}
    >
      <span className="simnote__icon">
        {app.icon || !note.icon ? <SimAppIcon app={app} /> : <img className="simnote__mask" src={note.icon} alt="" draggable={false} />}
      </span>
      <div className="simnote__body">
        <div className="simnote__head">
          <span className="simnote__app">{app.name}</span>
          {note.subText && <span className="simnote__sub">· {note.subText}</span>}
          {note.when > 0 && (
            <span className={note.chronometer ? 'simnote__timer' : 'simnote__age'}>
              · {note.chronometer ? timerText(note, now) : ageOf(note.when, now)}
            </span>
          )}
          <span className="simnote__gap" />
          {onDismiss && <button className="simnote__button" aria-label="Dismiss" title="Dismiss" onClick={act(onDismiss)}>×</button>}
          {more && (
            <button className={`simnote__button simnote__more${open ? ' on' : ''}`} aria-label={open ? 'Show less' : 'Show more'} aria-expanded={open} onClick={act(() => setOpen(!open))}>
              <svg viewBox="0 0 12 12" aria-hidden><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          )}
        </div>
        {card ? (
          <img className="simnote__card" src={card} alt={[note.title, note.text].filter(Boolean).join(', ')} draggable={false} />
        ) : (
          <div className="simnote__row">
            <div className="simnote__words">
              {note.title && <div className="simnote__title">{note.title}</div>}
              {(open && long) || note.text ? <div className={`simnote__text${open ? ' on' : ''}`}>{(open && long) || note.text}</div> : null}
            </div>
            {image && <img className="simnote__large" src={image} alt="" draggable={false} />}
          </div>
        )}
        {!card && <Progress note={note} />}
        {open && !card && note.picture && <img className="simnote__picture" src={note.picture} alt="" draggable={false} />}
        {(open || headsUp || !more) && note.actions.length > 0 && (
          <div className="simnote__actions">
            {note.actions.map((label, i) => <button key={i} onClick={act(() => props.onAction(i + 1))}>{label}</button>)}
          </div>
        )}
      </div>
    </div>
  )
}
