// What a changed file looked like before, for the diff tab: kept when the agent is about to change it,
// otherwise the last commit. All of it stays in memory.

import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'

const MAX_BYTES = 400 * 1024
const MAX_FILES = 300

/** The text of a file, null if there is none. Throws for what cannot be compared. */
export async function textOf(path) {
  let info
  try { info = await stat(path) } catch { return null }
  if (!info.isFile()) throw new Error('Not a file')
  if (info.size > MAX_BYTES) throw new Error('The file is too large to compare')
  const text = await readFile(path, 'utf8')
  if (text.includes('\0')) throw new Error('A binary file cannot be compared')
  return text
}

const before = new Map() // full path -> text before the agent's first change, null: there was no file

const keyOf = (path) => (process.platform === 'win32' ? path.toLowerCase() : path)

/** Called before a tool runs. Only the first call of a file counts. */
export async function keepBefore(path) {
  const key = keyOf(path)
  if (before.has(key)) return
  try {
    const text = await textOf(path)
    if (before.has(key)) return
    before.set(key, text)
    if (before.size > MAX_FILES) before.delete(before.keys().next().value)
  } catch {} // too large or binary: nothing to keep
}

export const keptBefore = (path) => before.get(keyOf(path))

/**
 * A name from a shell command whose folder is not known: the workspace's own file of that name, else the only
 * file in a folder below it that ends with it. Returns { file } relative to the root, or { error }.
 */
export async function locate(root, name) {
  const isFile = (rel) => stat(root + '/' + rel).then((s) => s.isFile(), () => false)
  if (await isFile(name)) return { file: name }
  const listed = await new Promise((done) => execFile('git', ['-C', root, '-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeout: 10000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => done(err ? '' : stdout)))
  const hits = []
  for (const rel of new Set(listed.split('\0'))) if (rel.endsWith('/' + name) && (await isFile(rel))) hits.push(rel)
  if (hits.length === 1) return { file: hits[0] }
  return { error: hits.length ? 'Several files are named ' + name + ': ' + hits.slice(0, 3).join(', ') : 'Not found in the workspace folder: ' + name }
}

export const forgetAll = () => before.clear()

/** The file as of the last commit, null if it is not in it. Throws outside a git repository. */
export function committed(root, rel) {
  const git = (args) => new Promise((done, fail) => execFile('git', ['-C', root, ...args], { timeout: 10000, windowsHide: true, maxBuffer: MAX_BYTES * 2 }, (err, stdout) => (err ? fail(err) : done(stdout))))
  return git(['rev-parse', '--git-dir']).then(() => git(['show', 'HEAD:./' + rel]).catch(() => null), () => { throw new Error('Not a git repository, and the earlier text of the file was not seen') })
}
