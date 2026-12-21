#!/usr/bin/env node
/**
 * Fork-only: build the trackpad buzz helper (`resources/bin/haptic-helper`) from
 * native/haptic-helper/src. Same shape as build-sim-helper.mjs: clang per arch slice, lipo, ad-hoc
 * sign; the private MultitouchSupport framework is dlopen'ed at RUN time, so the build needs only
 * the Xcode command line tools. The output is gitignored (resources/bin/ is). macOS only.
 *
 * Usage: node scripts/build-haptic-helper.mjs [--force] [--verbose] [--host-arch-only]
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(repoRoot, 'native', 'haptic-helper', 'src')
const outDir = path.join(repoRoot, 'resources', 'bin')
const outFile = path.join(outDir, 'haptic-helper')
const markerFile = path.join(outDir, '.haptic-helper-build-hash')

const RECIPE_REV = 'r1'
// kIOMainPortDefault needs macOS 12.
const ARCHS = [
  { arch: 'arm64', minOs: '12.0' },
  { arch: 'x86_64', minOs: '12.0' }
]
const FRAMEWORKS = ['Foundation', 'IOKit', 'CoreFoundation']
const CFLAGS = ['-fobjc-arc', '-O2', '-Wall']

const force = process.argv.includes('--force')
const verbose = process.argv.includes('--verbose')
const hostOnly = process.argv.includes('--host-arch-only')

function run(cmd, args) {
  if (verbose) console.log(`$ ${cmd} ${args.join(' ')}`)
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

if (process.platform !== 'darwin') {
  console.log('[haptic-helper] macOS only — skipping')
  process.exit(0)
}

const sources = fs.readdirSync(srcDir).filter((f) => /\.(m|h)$/.test(f)).sort()
const hash = crypto.createHash('sha256')
for (const f of sources) hash.update(f).update(fs.readFileSync(path.join(srcDir, f)))
const archs = hostOnly ? ARCHS.filter((a) => a.arch === os.arch().replace('x64', 'x86_64')) : ARCHS
const marker = `${hash.digest('hex')} ${RECIPE_REV} ${archs.map((a) => a.arch).join('+')}\n`

if (!force && fs.existsSync(outFile) && fs.existsSync(markerFile) && fs.readFileSync(markerFile, 'utf8') === marker) {
  console.log(`[haptic-helper] up to date: ${path.relative(repoRoot, outFile)}`)
  process.exit(0)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haptic-helper-build-'))
try {
  const slices = []
  for (const { arch, minOs } of archs) {
    const out = path.join(tmp, `haptic-helper-${arch}`)
    run('clang', [
      ...CFLAGS, '-arch', arch, `-mmacosx-version-min=${minOs}`,
      ...FRAMEWORKS.flatMap((f) => ['-framework', f]),
      ...sources.filter((f) => f.endsWith('.m')).map((f) => path.join(srcDir, f)),
      '-o', out
    ])
    slices.push(out)
  }
  fs.mkdirSync(outDir, { recursive: true })
  const staged = path.join(outDir, `.haptic-helper.${process.pid}.tmp`)
  if (slices.length === 1) fs.copyFileSync(slices[0], staged)
  else run('lipo', ['-create', ...slices, '-output', staged])
  fs.chmodSync(staged, 0o755)
  try { run('codesign', ['--force', '--sign', '-', staged]) } catch { /* unsigned still runs locally */ }
  fs.renameSync(staged, outFile)
  fs.writeFileSync(markerFile, marker)
  const info = run('lipo', ['-info', outFile]).trim()
  console.log(`[haptic-helper] built ${path.relative(repoRoot, outFile)} — ${info.replace(/^.*: /, '')}`)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
