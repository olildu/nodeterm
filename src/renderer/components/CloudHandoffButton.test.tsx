// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { DEFAULT_SETTINGS, type Project } from '@shared/types'
import { CloudHandoffButton } from './CloudHandoff'
import { useProjects } from '../state/projects'
import { useSettings } from '../state/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const project = { id: 'p1', name: 'P', cwd: '/work/p', nodes: [] } as unknown as Project

let root: Root
let host: HTMLDivElement
const run = vi.fn(async () => ({ ok: true, data: { tab: { id: 'p1', name: 'P' }, where: 'mac', agents: 0, warm: false } }))

beforeEach(() => {
  ;(window as unknown as { nodeTerminal: unknown }).nodeTerminal = {
    cloudHandoff: { run, onProgress: () => () => {} }
  }
  useProjects.setState({ projects: [project], activeProjectId: 'p1' })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  run.mockClear()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useProjects.setState({ projects: [], activeProjectId: '' })
  useSettings.setState({ settings: DEFAULT_SETTINGS })
})

async function mount(): Promise<void> {
  await act(async () => {
    root.render(<CloudHandoffButton projectId="p1" hasNode={() => true} onReopen={() => 'x'} />)
  })
}

describe('CloudHandoffButton', () => {
  it('renders nothing and asks nothing while no host is set', async () => {
    useSettings.setState({ settings: { ...DEFAULT_SETTINGS, cloudHandoffHost: '' } })
    await mount()
    expect(host.querySelector('button')).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('shows the button once a host is set', async () => {
    useSettings.setState({ settings: { ...DEFAULT_SETTINGS, cloudHandoffHost: 'my-box' } })
    await mount()
    expect(host.querySelector('button')?.textContent).toContain('Cloud')
    expect(run).toHaveBeenCalledWith({ verb: 'where', tabId: 'p1' })
  })

  it('hides again when main answers notConfigured', async () => {
    useSettings.setState({ settings: { ...DEFAULT_SETTINGS, cloudHandoffHost: 'my-box' } })
    run.mockResolvedValueOnce({ ok: false, notConfigured: true } as never)
    await mount()
    expect(host.querySelector('button')).toBeNull()
  })
})
