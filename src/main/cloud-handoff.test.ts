import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import {
  cloudHandoffArgs,
  cloudHandoffEnv,
  cloudHandoffScriptCandidates,
  finishError,
  progressLine,
  registerCloudHandoffIpc
} from './cloud-handoff'
import type { CloudHandoffRequest, CloudHandoffResult } from '../shared/types'

describe('cloudHandoffArgs', () => {
  const tab = 'project-mwdlnn80-ae7fa466'
  it('maps each verb to the script argv', () => {
    expect(cloudHandoffArgs({ verb: 'where', tabId: tab })).toEqual(['where', tab])
    expect(cloudHandoffArgs({ verb: 'plan', tabId: tab })).toEqual(['plan', tab, '--json'])
    expect(cloudHandoffArgs({ verb: 'out', tabId: tab })).toEqual(['out', tab])
    expect(cloudHandoffArgs({ verb: 'back', tabId: tab })).toEqual(['back', tab])
    expect(cloudHandoffArgs({ verb: 'warm-on', tabId: tab })).toEqual(['warm', 'on', tab])
    expect(cloudHandoffArgs({ verb: 'warm-off', tabId: tab })).toEqual(['warm', 'off', tab])
    expect(cloudHandoffArgs({ verb: 'setup', tabId: tab })).toEqual(['setup'])
  })
  it('setup still needs a well-formed id to route its progress', () => {
    expect(typeof cloudHandoffArgs({ verb: 'setup', tabId: '../x' })).toBe('string')
  })
  it('puts the task text after -- as one line', () => {
    expect(cloudHandoffArgs({ verb: 'queue', tabId: tab, node: 'term-a1', text: '--force\nrun tests' })).toEqual([
      'queue',
      tab,
      'term-a1',
      '--',
      '--force run tests'
    ])
  })
  it.each([
    [{ verb: 'out', tabId: '../x' }],
    [{ verb: 'out', tabId: 'a b' }],
    [{ verb: 'out', tabId: '-rf' + ';' }],
    [{ verb: 'queue', tabId: tab, node: '$(id)', text: 'x' }],
    [{ verb: 'queue', tabId: tab, node: 'term-a1', text: '   ' }],
    [{ verb: 'queue', tabId: tab, node: 'term-a1', text: 'x'.repeat(4001) }],
    [{ verb: 'rm', tabId: tab }]
  ])('refuses %j', (req) => {
    expect(typeof cloudHandoffArgs(req as never)).toBe('string')
  })
})

describe('progressLine', () => {
  it('reads the JSON message or error, else the raw line', () => {
    expect(progressLine('{"t":"10:00:00","msg":"final copy"}')).toBe('final copy')
    expect(progressLine('{"error":"no tab named x"}')).toBe('no tab named x')
    expect(progressLine('handoff: refusing to hand off')).toBe('refusing to hand off')
    expect(progressLine('   ')).toBeNull()
  })
})

describe('cloudHandoffScriptCandidates', () => {
  it('tries the override, then the copy inside the app, then the repo copy (dev)', () => {
    expect(cloudHandoffScriptCandidates({ NODETERM_HANDOFF_SCRIPT: '/x/h' }, '/App/Resources', '/repo')).toEqual([
      '/x/h',
      '/App/Resources/cloud-handoff/handoff',
      '/repo/resources/cloud-handoff/handoff'
    ])
  })

  it('skips what is not there, and never looks in a personal checkout', () => {
    const all = cloudHandoffScriptCandidates({}, undefined, '/repo')
    expect(all).toEqual(['/repo/resources/cloud-handoff/handoff'])
    expect(all.join('\n')).not.toMatch(/Documents/)
  })

  it('the bundled script ships with the mac build', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(pkg.build.mac.extraResources).toContainEqual({ from: 'resources/cloud-handoff', to: 'cloud-handoff' })
    expect(readFileSync('resources/cloud-handoff/handoff', 'utf8').replace(/\r\n/g, '\n')).toMatch(/^#!\/usr\/bin\/env python3\n/)
    expect(readFileSync('resources/cloud-handoff/box/install.sh', 'utf8')).toMatch(/HANDOFF_CANVAS_SHIM_DIR/)
  })
})

describe('cloudHandoffEnv', () => {
  it('passes the settings to the script', () => {
    const env = cloudHandoffEnv(
      { cloudHandoffHost: ' my-box ', cloudHandoffClaudeArgs: '--model opus', cloudHandoffMbPerAgent: 2000 },
      { PATH: '/p', HOME: '/h' }
    )
    expect(env).toMatchObject({
      HOME: '/h',
      HANDOFF_JSON: '1',
      HANDOFF_HOST: 'my-box',
      HANDOFF_CLAUDE_ARGS: '--model opus',
      HANDOFF_MB_PER_AGENT: '2000'
    })
    expect(env.PATH?.split(':')).toContain('/p')
    expect(env.PATH?.split(':')).toContain('/opt/homebrew/bin')
  })

  it('never hands ssh an option for a host, and clamps the rest', () => {
    expect(cloudHandoffEnv({ cloudHandoffHost: '-oProxyCommand=touch /tmp/x' }, {}).HANDOFF_HOST).toBe('')
    expect(cloudHandoffEnv({ cloudHandoffHost: 'a b' }, {}).HANDOFF_HOST).toBe('')
    expect(cloudHandoffEnv({ cloudHandoffHost: 'me@box' }, {}).HANDOFF_HOST).toBe('me@box')
    const env = cloudHandoffEnv({ cloudHandoffClaudeArgs: 'a\nb', cloudHandoffMbPerAgent: 5 }, {})
    expect(env.HANDOFF_CLAUDE_ARGS).toBe('a b')
    expect(env.HANDOFF_MB_PER_AGENT).toBe('256')
    expect(cloudHandoffEnv({}, {})).toMatchObject({ HANDOFF_CLAUDE_ARGS: '--permission-mode auto', HANDOFF_MB_PER_AGENT: '1200' })
  })
})

describe('finishError', () => {
  it('names our own timeout instead of the signal exit', () => {
    expect(finishError(null, '', true)).toMatch(/^timed out after 90 s/)
    expect(finishError(130, 'handoff: cancelled', true)).toMatch(/^timed out/)
    expect(finishError(1, '{"error":"no tab named x"}', false)).toBe('no tab named x')
    expect(finishError(2, '', false)).toBe('exited with 2')
    expect(finishError(0, '', false)).toBeUndefined()
  })
})

describe('registerCloudHandoffIpc', () => {
  const tab = 'project-a1'
  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = vi.fn(() => {
      setImmediate(() => child.emit('close', null))
      return true
    })
    return child
  }
  function setup(host: string) {
    let handler: ((req: CloudHandoffRequest) => Promise<CloudHandoffResult>) | undefined
    const child = fakeChild()
    const spawn = vi.fn(() => child)
    const send = vi.fn()
    registerCloudHandoffIpc({
      handle: (_c, fn) => (handler = fn),
      send,
      getSettings: () => ({ cloudHandoffHost: host }),
      spawn: spawn as never,
      scriptPath: () => '/s/handoff'
    })
    return { run: (req: CloudHandoffRequest) => handler!(req), spawn, child, send }
  }

  it('refuses every verb with notConfigured while no host is set, and starts nothing', async () => {
    const { run, spawn } = setup('')
    for (const verb of ['where', 'plan', 'out', 'setup'] as const) {
      const r = await run({ verb, tabId: tab })
      expect(r).toMatchObject({ ok: false, notConfigured: true })
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('runs setup as a long verb with the host in its env', async () => {
    const { run, spawn, child, send } = setup('my-box')
    const p = run({ verb: 'setup', tabId: tab })
    expect(spawn).toHaveBeenCalledWith('/usr/bin/env', ['python3', '/s/handoff', 'setup'], expect.anything())
    const calls = spawn.mock.calls as unknown as [string, string[], { env: Record<string, string> }][]
    expect(calls[0][2].env.HANDOFF_HOST).toBe('my-box')
    expect(await run({ verb: 'setup', tabId: 'project-b2' })).toMatchObject({ ok: false })
    child.stdout.write('{"msg":"step 1 of 4: checking my-box"}\n')
    await new Promise((r) => setImmediate(r))
    child.emit('close', 0)
    expect(await p).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledWith(expect.anything(), { tabId: tab, verb: 'setup', line: 'step 1 of 4: checking my-box' })
    expect(send).toHaveBeenCalledWith(expect.anything(), { tabId: tab, verb: 'setup', done: true, ok: true })
  })

  it('marks a short verb killed by its own timer as timedOut', async () => {
    vi.useFakeTimers()
    try {
      const { run, child } = setup('my-box')
      const p = run({ verb: 'plan', tabId: tab })
      vi.advanceTimersByTime(90_000)
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      child.emit('close', 130)
      const r = await p
      expect(r).toMatchObject({ ok: false, timedOut: true })
      expect(r.error).toMatch(/^timed out after 90 s/)
    } finally {
      vi.useRealTimers()
    }
  })
})
