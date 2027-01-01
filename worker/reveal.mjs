// Shows a file outside the workspace in the system's file manager: Orca itself can only open files inside one.

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'

const kind = async (path) => {
  try { return (await stat(path)).isDirectory() ? 'folder' : 'file' } catch { return null }
}

/**
 * The program that shows this path. Windows and macOS mark the file in its folder; elsewhere only a folder is ever
 * handed to xdg-open, because it would open (or run) a file.
 */
export function revealCommand(platform, path, type) {
  const folder = type === 'folder' ? path : dirname(path)
  if (platform === 'win32') {
    const win = (p) => p.replace(/\//g, '\\')
    // Explorer reads its command line itself: the quotes belong around the path only, not around "/select,".
    return { command: 'explorer.exe', args: [type === 'file' ? `/select,"${win(path)}"` : `"${win(folder)}"`], options: { windowsVerbatimArguments: true } }
  }
  if (platform === 'darwin') return { command: 'open', args: type === 'file' ? ['-R', path] : [folder], options: {} }
  return { command: 'xdg-open', args: [folder], options: {} }
}

const run = ({ command, args, options }) => new Promise((done) => {
  const child = spawn(command, args, { ...options, stdio: 'ignore', detached: process.platform !== 'win32' })
  // Some file managers keep xdg-open running until their window is closed.
  const late = setTimeout(() => done({ opened: true }), 2000)
  const end = (answer) => { clearTimeout(late); done(answer) }
  child.on('error', (e) => end({ opened: false, error: `${command}: ${e.message}` }))
  // Explorer ends with code 1 also when it has opened the window.
  child.on('exit', (code) => end(code && process.platform !== 'win32' ? { opened: false, error: `${command} ended with code ${code}` } : { opened: true }))
  child.unref()
})

/** Shows the file, or its folder if the file is gone. */
export async function reveal(path, start = run) {
  let type = await kind(path)
  if (!type && (await kind(dirname(path))) !== 'folder') return { opened: false, error: 'The folder does not exist: ' + dirname(path) }
  return start(revealCommand(process.platform, path, type))
}
