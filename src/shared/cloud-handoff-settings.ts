/**
 * Fork-only: the Cloud hand-off settings, read back safely. settings.json is hand-editable and the
 * host ends up as an ssh argument, so a value that could read as an option (`-oProxyCommand=…`) or
 * carry whitespace is refused rather than passed on.
 */
import { DEFAULT_SETTINGS, type Settings } from './types'

/** An ssh host alias or `user@host[:port]`; never starting with `-`. */
const HOST_RE = /^[A-Za-z0-9._@:%+][A-Za-z0-9._@:%+-]{0,252}$/

export const CLOUD_HANDOFF_MB_MIN = 256
export const CLOUD_HANDOFF_MB_MAX = 65536

export function sanitizeCloudHandoffHost(v: unknown): string {
  if (typeof v !== 'string') return ''
  const host = v.trim()
  return HOST_RE.test(host) ? host : ''
}

/** One line: the script splices it into a shell command on the box. */
export function sanitizeCloudHandoffClaudeArgs(v: unknown): string {
  if (typeof v !== 'string') return DEFAULT_SETTINGS.cloudHandoffClaudeArgs
  return v.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 500)
}

export function sanitizeCloudHandoffMb(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_SETTINGS.cloudHandoffMbPerAgent
  return Math.min(CLOUD_HANDOFF_MB_MAX, Math.max(CLOUD_HANDOFF_MB_MIN, Math.round(v)))
}

export type CloudHandoffSettings = Pick<Settings, 'cloudHandoffHost' | 'cloudHandoffClaudeArgs' | 'cloudHandoffMbPerAgent'>

export function sanitizeCloudHandoffSettings(s: Partial<CloudHandoffSettings>): CloudHandoffSettings {
  return {
    cloudHandoffHost: sanitizeCloudHandoffHost(s.cloudHandoffHost),
    cloudHandoffClaudeArgs: sanitizeCloudHandoffClaudeArgs(s.cloudHandoffClaudeArgs),
    cloudHandoffMbPerAgent: sanitizeCloudHandoffMb(s.cloudHandoffMbPerAgent)
  }
}
