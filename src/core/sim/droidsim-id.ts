import { createHash } from 'node:crypto'
import path from 'node:path'

/**
 * The droidsim instance an APK runs in when nobody named one: the file's name plus a short hash of
 * its folder. Rebuilding the same project therefore updates the same instance (and keeps the app's
 * data), while two projects' `app-release.apk` stay apart.
 */
export function droidsimIdForApk(apk: string): string {
  const stem = path.basename(apk).replace(/\.apk$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'app'
  return `droidsim:${stem}-${createHash('sha256').update(path.dirname(path.resolve(apk))).digest('hex').slice(0, 6)}`
}
