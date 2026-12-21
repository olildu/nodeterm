/**
 * The live picture of a droidsim app: `sim-helper window` copies the app's own window (~60 fps), where
 * a droidsim screenshot takes up to 100 ms and holds up every tap behind it. macOS only, and only with
 * the Screen Recording permission. Whenever the state is not `live`, the caller takes screenshots.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { SIM_MSG_FRAME, SIM_MSG_JSON, SimFrameParser } from '../../../src/core/sim/frames'
import { enginePid, type WindowState } from './droidsim-core'
import { log } from './wire'

export interface FeedConfig {
  on: boolean
  maxFps: number
  scale: number
  quality: number
}

const RETRY_MS = 5000

export class WindowFeed {
  state: WindowState | '' = ''
  private child: ChildProcess | null = null
  private starting = false
  private retryAt = 0
  private display = { w: 0, h: 0 }

  constructor(
    private readonly confFile: string,
    private readonly onFrame: (payload: Buffer) => void,
    private readonly onState: (state: WindowState) => void
  ) {}

  get running(): boolean {
    return this.child !== null
  }

  /** Start it, or tell a running one about a new rate, size or display shape. */
  async set(config: FeedConfig, display: { width: number; height: number }): Promise<void> {
    if (this.child) {
      if (display.width !== this.display.w || display.height !== this.display.h) {
        this.display = { w: display.width, h: display.height }
        this.send({ cmd: 'display', ...this.display })
      }
      return this.send({ cmd: 'stream', ...config })
    }
    if (!config.on || this.starting || Date.now() < this.retryAt) return
    const bin = path.join(path.dirname(process.argv[1] ?? ''), 'sim-helper')
    if (!fs.existsSync(bin)) return this.to('failed')
    this.starting = true
    this.retryAt = Date.now() + RETRY_MS
    try {
      const pid = enginePid(await new Promise<string>((r) => execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 16 << 20 }, (_e, out) => r(out ?? ''))), this.confFile)
      if (pid === null) return this.to('no-window')
      this.display = { w: display.width, h: display.height }
      const child = spawn(bin, ['window', String(pid), String(display.width), String(display.height)], { stdio: ['pipe', 'pipe', 'pipe'] })
      this.child = child
      const parser = new SimFrameParser()
      child.stdout.on('data', (b: Buffer) => {
        if (this.child !== child) return
        try {
          for (const m of parser.push(b)) {
            if (m.type === SIM_MSG_FRAME) this.onFrame(m.payload)
            else if (m.type === SIM_MSG_JSON) {
              const e = m.json as { event?: unknown; state?: unknown } | null
              if (e?.event === 'window' && typeof e.state === 'string') this.to(e.state as WindowState)
            }
          }
        } catch (err) {
          log('window feed:', (err as Error).message)
          child.kill()
        }
      })
      child.stderr.on('data', (b: Buffer) => log('window feed:', b.toString('utf8').trim()))
      child.stdin.on('error', () => undefined)
      const gone = (): void => {
        if (this.child !== child) return
        this.child = null
        this.to('failed')
      }
      child.once('error', gone)
      child.once('close', gone)
      this.send({ cmd: 'stream', ...config })
    } finally {
      this.starting = false
    }
  }

  stop(): void {
    const child = this.child
    this.child = null
    this.retryAt = 0
    this.state = ''
    child?.stdin?.end()
    child?.kill()
  }

  private to(state: WindowState): void {
    if (state === this.state) return
    this.state = state
    this.onState(state)
  }

  private send(msg: Record<string, unknown>): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(`${JSON.stringify(msg)}\n`)
  }
}
