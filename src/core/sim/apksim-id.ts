import { createHash } from 'node:crypto'
import path from 'node:path'

/**
 * The apksim name an APK runs under when nobody gave one: the file's name plus a short hash of
 * its folder. Rebuilding the same project therefore updates the same instance (and keeps the app's
 * data), while two projects' `app-release.apk` stay apart.
 */
export function apksimIdForApk(apk: string): string {
  const stem = path.basename(apk).replace(/\.apk$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'app'
  return `apksim:${stem}-${createHash('sha256').update(path.dirname(path.resolve(apk))).digest('hex').slice(0, 6)}`
}
