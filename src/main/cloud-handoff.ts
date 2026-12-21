/**
 * Fork-only (cross build): the Cloud button's bridge to the bundled `cloud-handoff` script, which
 * moves a tab's Claude agents to a cloud box and back (`handoff out|back <tab>`), and installs the
 * box side (`handoff setup`). The box is the user's own SSH host, named in Settings.
 *
 * The script is the whole implementation; this file only runs it. Rules:
 * - argv only, never a shell: ids are checked against a closed pattern and the task text rides one
 *   argv element after `--`, so nothing the renderer sends can become a flag or shell syntax.
 * - one long run (out/back) per tab at a time; a second request is refused, not queued.
 * - progress is the script's own log, one JSON line per step (HANDOFF_JSON=1), forwarded verbatim
 *   on `cloudHandoffProgress`, then one `done` event with the exit status.
 * - a missing script answers `notInstalled`, and no host in Settings answers `notConfigured`, so
 *   the button hides instead of failing.
 * - the settings reach the script as env (HANDOFF_HOST, …), read at each run, so a change in
 *   Settings applies to the next click.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '../shared/ipc'
import { sanitizeCloudHandoffSettings, type CloudHandoffSettings } from '../shared/cloud-handoff-settings'
import type { CloudHandoffProgress, CloudHandoffRequest, CloudHandoffResult, CloudHandoffVerb } from '../shared/types'

const ID_RE = /^[A-Za-z0-9._-]{1,120}$/
const SHORT_TIMEOUT_MS = 90_000
const MAX_TEXT = 4000

/** Where the hand-off script may live, in the order they are tried: a developer's override, then
 *  the copy shipped inside the app. Under `electron-vite dev` the repo's copy stands in for the
 *  latter. Pure; tested. */
export function cloudHandoffScriptCandidates(
  env: Record<string, string | undefined>,
  resourcesPath: string | undefined,
  cwd: string
): string[] {
  return [
    env.NODETERM_HANDOFF_SCRIPT,
    resourcesPath ? join(resourcesPath, 'cloud-handoff', 'handoff') : undefined,
    join(cwd, 'resources', 'cloud-handoff', 'handoff')
  ].filter((p): p is string => !!p)
}

/** The first candidate that exists; the last one (named in the "not found" error) when none does. */
export function cloudHandoffScriptPath(exists: (p: string) => boolean = existsSync): string {
  const all = cloudHandoffScriptCandidates(process.env, process.resourcesPath, process.cwd())
  return all.find((p) => exists(p)) ?? all[all.length - 1]
}

/** The script's env for the current settings. Pure; tested. */
export function cloudHandoffEnv(
  settings: Partial<CloudHandoffSettings>,
  base: Record<string, string | undefined>
): Record<string, string | undefined> {
  const s = sanitizeCloudHandoffSettings(settings)
  return {
    ...base,
    // A GUI app does not inherit the login PATH: ssh, rsync, git, tmux and python3 must resolve.
    PATH: ['/opt/homebrew/bin', '/usr/local/bin', base.PATH, '/usr/bin', '/bin', '/usr/sbin', '/sbin']
      .filter(Boolean)
      .join(':'),
    HANDOFF_JSON: '1',
    HANDOFF_HOST: s.cloudHandoffHost,
    HANDOFF_CLAUDE_ARGS: s.cloudHandoffClaudeArgs,
    HANDOFF_MB_PER_AGENT: String(s.cloudHandoffMbPerAgent)
  }
}

export const NOT_CONFIGURED_ERROR =
  'No cloud box set. Name an SSH host alias in Settings → Agents → Cloud hand-off.'

/** The script's argv for a request, or an error string. Pure; tested. */
export function cloudHandoffArgs(req: CloudHandoffRequest): string[] | string {
  if (!req || typeof req !== 'object') return 'bad request'
  const { verb, tabId } = req
  if (typeof tabId !== 'string' || !ID_RE.test(tabId)) return 'bad tab id'
  switch (verb) {
    case 'where':
      return ['where', tabId]
    case 'plan':
      return ['plan', tabId, '--json']
    case 'out':
      return ['out', tabId]
    case 'back':
      return ['back', tabId]
    case 'back-force':
      return ['back', tabId, '--force']
    case 'bind':
      if (typeof req.node !== 'string' || !ID_RE.test(req.node)) return 'bad node id'
      if (typeof req.canvasNode !== 'string' || !ID_RE.test(req.canvasNode)) return 'bad canvas node id'
      return ['bind', tabId, req.node, req.canvasNode]
    case 'reconnect':
      if (typeof req.node !== 'string' || !ID_RE.test(req.node)) return 'bad node id'
      return ['reconnect', tabId, req.node]
    case 'warm-on':
      return ['warm', 'on', tabId]
    case 'warm-off':
      return ['warm', 'off', tabId]
    case 'setup':
      // Not about the tab: the id only routes the progress lines to the window that asked.
      return ['setup']
    case 'queue': {
      if (typeof req.node !== 'string' || !ID_RE.test(req.node)) return 'bad node id'
      if (typeof req.text !== 'string') return 'no task text'
      // One line: the box types it into the agent's prompt, where a newline would submit early.
      const text = req.text.replace(/[\r\n]+/g, ' ').trim()
      if (!text || text.length > MAX_TEXT || text.includes('\0')) return 'task text is empty or too long'
      return ['queue', tabId, req.node, '--', text]
    }
    default:
      return 'unknown verb'
  }
}

const LONG: ReadonlySet<CloudHandoffVerb> = new Set(['out', 'back', 'back-force', 'setup'])
/** Setup installs one box for every tab, so it runs once at a time whoever asked. */
const SETUP_KEY = '\0setup'

/** The error for a run that ended; a short verb killed by our own timer says so (the bare signal
 *  exit, 130 or null, reads like a crash). Pure; tested. */
export function finishError(code: number | null, stderr: string, timedOut: boolean): string | undefined {
  if (timedOut) return `timed out after ${SHORT_TIMEOUT_MS / 1000} s (is the box reachable?)`
  if (code === 0) return undefined
  return stderr.split('\n').map(progressLine).filter(Boolean).join('\n') || `exited with ${code}`
}

/** One progress line from the script's stdout/stderr: its JSON `msg`/`error`, else the raw text. */
export function progressLine(raw: string): string | null {
  const line = raw.trim()
  if (!line) return null
  if (line.startsWith('{')) {
    try {
      const j = JSON.parse(line) as { msg?: unknown; error?: unknown }
      if (typeof j.msg === 'string') return j.msg
      if (typeof j.error === 'string') return j.error
    } catch {
      /* not JSON: show it as it is */
    }
  }
  return line.replace(/^handoff: /, '')
}

export interface CloudHandoffDeps {
  handle: (channel: string, fn: (req: CloudHandoffRequest) => Promise<CloudHandoffResult>) => void
  send: (channel: string, payload: CloudHandoffProgress) => void
  /** Read at each run: the host and its options come from Settings. */
  getSettings: () => Partial<CloudHandoffSettings>
  /** Tests only. */
  spawn?: typeof spawn
  scriptPath?: () => string
}

export function registerCloudHandoffIpc(deps: CloudHandoffDeps): void {
  const running = new Map<string, ChildProcess>()

  deps.handle(IPC.cloudHandoffRun, async (req: CloudHandoffRequest): Promise<CloudHandoffResult> => {
    if (req?.verb === 'cancel') {
      // The script decides: it stops only while nothing has been stopped or moved yet.
      const child = typeof req.tabId === 'string' ? running.get(req.tabId) : undefined
      if (!child) return { ok: false, error: 'Nothing is running for this tab.' }
      child.kill('SIGTERM')
      return { ok: true }
    }
    const args = cloudHandoffArgs(req)
    if (typeof args === 'string') return { ok: false, error: args }
    const env = cloudHandoffEnv(deps.getSettings(), process.env)
    if (!env.HANDOFF_HOST) return { ok: false, notConfigured: true, error: NOT_CONFIGURED_ERROR }
    const script = (deps.scriptPath ?? cloudHandoffScriptPath)()
    if (!deps.scriptPath && !existsSync(script))
      return { ok: false, notInstalled: true, error: `cloud-handoff not found at ${script}` }
    const long = LONG.has(req.verb)
    const key = req.verb === 'setup' ? SETUP_KEY : req.tabId
    if (long && running.has(key))
      return { ok: false, error: req.verb === 'setup' ? 'The box is already being set up.' : 'A move for this tab is already running.' }

    return await new Promise<CloudHandoffResult>((resolve) => {
      const child = (deps.spawn ?? spawn)('/usr/bin/env', ['python3', script, ...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      if (long) {
        running.set(key, child)
        // Cancel addresses the tab that asked, whatever key the run is held under.
        if (key !== req.tabId) running.set(req.tabId, child)
      }
      let stdout = ''
      let stderr = ''
      let pending = ''
      const emit = (raw: string): void => {
        const line = progressLine(raw)
        if (line && long) deps.send(IPC.cloudHandoffProgress, { tabId: req.tabId, verb: req.verb, line })
      }
      child.stdout.on('data', (b: Buffer) => {
        const s = b.toString('utf8')
        stdout += s
        if (!long) return
        pending += s
        const parts = pending.split('\n')
        pending = parts.pop() ?? ''
        parts.forEach(emit)
      })
      child.stderr.on('data', (b: Buffer) => {
        stderr += b.toString('utf8')
      })
      let timedOut = false
      const timer = long
        ? null
        : setTimeout(() => {
            timedOut = true
            child.kill('SIGTERM')
          }, SHORT_TIMEOUT_MS)
      let settled = false
      const finish = (ok: boolean, error?: string): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (long) {
          if (pending) emit(pending)
          if (running.get(key) === child) running.delete(key)
          if (running.get(req.tabId) === child) running.delete(req.tabId)
          deps.send(IPC.cloudHandoffProgress, { tabId: req.tabId, verb: req.verb, done: true, ok })
        }
        let data: unknown
        if (!long && ok) {
          try {
            data = JSON.parse(stdout.trim().split('\n').pop() || 'null')
          } catch {
            data = undefined
          }
        }
        resolve(timedOut ? { ok, data, error, timedOut } : { ok, data, error })
      }
      child.on('error', (e) => finish(false, `could not start the script: ${e.message}`))
      child.on('close', (code) => {
        const ok = code === 0 && !timedOut
        finish(ok, finishError(code, stderr, timedOut))
      })
    })
  })
}
