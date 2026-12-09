import { describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { parseDuSizes, sshSizesArgs } from './ssh-fs'

describe('SSH folder sizes', () => {
  it('parses du lines into bytes per name, names with spaces and tabs included', () => {
    expect(parseDuSizes('12\tsrc\n4\t.hidden\n8\tmy file\n3\ta\tb\n\nbad line\n')).toEqual({
      src: 12 * 1024,
      '.hidden': 4 * 1024,
      'my file': 8 * 1024,
      'a\tb': 3 * 1024
    })
  })

  // The remote command is generated shell: run it for real under /bin/sh, locally.
  it.skipIf(process.platform === 'win32')('the generated command sizes hidden and plain entries, and exits 3 on a missing folder', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ssh-sizes-'))
    try {
      mkdirSync(path.join(root, 'dir'))
      writeFileSync(path.join(root, 'dir', 'f'), Buffer.alloc(50_000))
      writeFileSync(path.join(root, '.dot'), 'x')
      writeFileSync(path.join(root, '..odd'), 'x')
      const cmd = (p: string): string => {
        const args = sshSizesArgs({ host: 'h', user: 'u' } as never, '/cp', p)
        return args[args.length - 1]
      }
      const out = parseDuSizes(execFileSync('/bin/sh', ['-c', cmd(root)], { encoding: 'utf8' }))
      expect(Object.keys(out).sort()).toEqual(['..odd', '.dot', 'dir'])
      expect(out.dir).toBeGreaterThanOrEqual(48 * 1024)
      let code = 0
      try {
        execFileSync('/bin/sh', ['-c', cmd(path.join(root, 'nope'))])
      } catch (e) {
        code = (e as { status: number }).status
      }
      expect(code).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
