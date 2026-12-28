// Sets the plugin's Claude Code status line up and takes it out again, only on the user's click. Claude Code
// tells the context window size to status lines alone, so this is the only way to show a percentage.

import { execFile } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', 'statusline', 'statusline.cjs')
const MARK = 'agent-graph/statusline.cjs'
const KEEP_MS = 7 * 24 * 3600 * 1000

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const ownDir = () => join(claudeDir(), 'agent-graph')
const settingsFile = () => join(claudeDir(), 'settings.json')

// A missing file is empty settings; a broken one is an error, so that it is never overwritten.
async function readSettings() {
  let text
  try { text = await readFile(settingsFile(), 'utf8') } catch (e) { if (e.code === 'ENOENT') return {}; throw e }
  try { return text.trim() ? JSON.parse(text) : {} } catch { throw new Error('settings.json of Claude Code is not valid JSON') }
}

async function writeSettings(settings) {
  const file = settingsFile()
  await copyFile(file, file + '.agent-graph-backup').catch(() => {})
  await writeFile(file + '.tmp', JSON.stringify(settings, null, 2) + '\n')
  await rename(file + '.tmp', file)
}

const isOurs = (settings) => String(settings.statusLine?.command ?? '').includes(MARK)

/** 'installed' | 'missing' | 'unavailable' (no Claude Code here, or its settings cannot be read). */
export async function statuslineState() {
  try {
    await stat(claudeDir())
    return isOurs(await readSettings()) ? 'installed' : 'missing'
  } catch {
    return 'unavailable'
  }
}

const hasNode = () => new Promise((done) => execFile('node', ['--version'], { timeout: 5000, windowsHide: true }, (err) => done(!err)))

// Node.js if there is one; on Windows the Orca app can run the script as well (its command line needs Git Bash).
async function command(script) {
  if (await hasNode()) return `node "${script}"`
  // The worker runs on the Orca app itself, or on a runtime in resources/runtime/<name>/.
  const apps = /[\\/]orca\.exe$/i.test(process.execPath) ? [process.execPath] : [join(dirname(process.execPath), '..', '..', '..', 'Orca.exe')]
  for (const app of process.platform === 'win32' ? apps.map((a) => a.replace(/\\/g, '/')) : []) {
    if (await stat(app).catch(() => null)) return `ELECTRON_RUN_AS_NODE=1 "${app}" "${script}"`
  }
  throw new Error('Node.js is needed for the status line and was not found')
}

/** Brings the installed copy of the script up to date with the plugin. */
export async function refreshStatusline() {
  if ((await statuslineState()) !== 'installed') return
  await copyFile(SOURCE, join(ownDir(), 'statusline.cjs'))
  const dir = join(ownDir(), 'context')
  for (const n of await readdir(dir).catch(() => [])) {
    const s = await stat(join(dir, n)).catch(() => null)
    if (s && Date.now() - s.mtimeMs > KEEP_MS) await rm(join(dir, n), { force: true })
  }
}

export async function installStatusline() {
  const settings = await readSettings()
  await mkdir(ownDir(), { recursive: true })
  await copyFile(SOURCE, join(ownDir(), 'statusline.cjs'))
  if (isOurs(settings)) return
  const cmd = await command(join(ownDir(), 'statusline.cjs').replace(/\\/g, '/'))
  await writeFile(join(ownDir(), 'previous.json'), JSON.stringify(settings.statusLine ?? {}))
  await writeSettings({ ...settings, statusLine: { ...settings.statusLine, type: 'command', command: cmd } })
}

/** Puts the earlier status line back. A line the user changed since is left alone. */
export async function removeStatusline() {
  const settings = await readSettings()
  if (!isOurs(settings)) return
  const previous = await readFile(join(ownDir(), 'previous.json'), 'utf8').then(JSON.parse).catch(() => ({}))
  if (previous.command) settings.statusLine = previous
  else delete settings.statusLine
  await writeSettings(settings)
  await rm(ownDir(), { recursive: true, force: true })
}

/** What the status line last noted in each Orca terminal: after /clear this is already the new session. */
export async function statuslineByTerminal() {
  const dir = join(ownDir(), 'context'), newest = new Map() // terminal -> { at, context }
  for (const n of await readdir(dir).catch(() => [])) {
    try {
      const file = join(dir, n), { mtimeMs } = await stat(file)
      const { terminal, ...context } = JSON.parse(await readFile(file, 'utf8'))
      if (terminal && !(newest.get(terminal)?.at > mtimeMs)) newest.set(terminal, { at: mtimeMs, context })
    } catch {}
  }
  return new Map([...newest].map(([terminal, x]) => [terminal, x.context]))
}

/** What the status line last noted for a session, or null. */
export async function statuslineContext(sessionId) {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return null
  return readFile(join(ownDir(), 'context', sessionId + '.json'), 'utf8').then(JSON.parse).catch(() => null)
}
