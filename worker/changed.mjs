// Which files a shell command changed, whatever wrote them: the folder is looked at before and after the call.

import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

const MAX_FILES = 5000 // a larger folder is not watched
const MAX_CHANGED = 20 // more is a checkout, an install or a build: no card for each file
const SKIP = new Set(['.git', 'node_modules'])

/** The files of a folder, relative to it: what git does not ignore, outside a repository everything. null: too many. */
async function listFiles(dir) {
  const listed = await new Promise((done) => execFile('git', ['-C', dir, '-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeout: 10000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => done(err ? null : stdout)))
  if (listed !== null) {
    const files = [...new Set(listed.split('\0').filter(Boolean))]
    return files.length > MAX_FILES ? null : files
  }
  const files = [], folders = ['']
  let seen = 0
  while (folders.length) {
    const folder = folders.pop()
    let entries
    try { entries = await readdir(dir + '/' + folder, { withFileTypes: true }) } catch { continue }
    if ((seen += entries.length) > MAX_FILES) return null
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP.has(e.name)) folders.push(folder + e.name + '/') }
      else if (e.isFile()) files.push(folder + e.name)
    }
  }
  return files
}

async function signatures(dir) {
  const files = await listFiles(dir)
  if (!files) return null
  const found = new Map()
  for (let i = 0; i < files.length; i += 200) {
    await Promise.all(files.slice(i, i + 200).map((f) => stat(dir + '/' + f).then((s) => { if (s.isFile()) found.set(f, s.mtimeMs + ':' + s.size) }, () => {})))
  }
  return found
}

/** The state of a folder before a call. null for a folder that is not watched: home, a drive or too many files. */
export async function snapshot(dir) {
  const full = resolve(dir)
  if (full === dirname(full) || full === resolve(homedir())) return null
  const files = await signatures(dir)
  return files && { dir: dir.replace(/\\/g, '/').replace(/\/+$/, ''), files }
}

/** The files written since the snapshot, with their full path; "created" are those that were not there. */
export async function changedSince(before) {
  const none = { files: [], created: [] }
  const now = before && (await signatures(before.dir))
  if (!now) return none
  const files = [], created = []
  for (const [f, signature] of now) {
    if (before.files.get(f) === signature) continue
    files.push(before.dir + '/' + f)
    if (!before.files.has(f)) created.push(before.dir + '/' + f)
  }
  return files.length > MAX_CHANGED ? none : { files, created }
}
