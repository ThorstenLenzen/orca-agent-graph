// Claude Code status line set up by the Agent Graph plugin. It notes each session's context for the graph,
// then runs the status line that was there before, so that one looks as it did.
// A copy of this file lives in <Claude config>/agent-graph/, so it keeps working if the plugin is removed.
const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  let s = {}
  try { s = JSON.parse(input) } catch {}
  const c = s.context_window || {}
  try {
    // Written before the first answer too: the graph then shows the model of a fresh or just cleared session.
    if (/^[A-Za-z0-9-]+$/.test(s.session_id || '')) {
      mkdirSync(join(__dirname, 'context'), { recursive: true })
      writeFileSync(join(__dirname, 'context', s.session_id + '.json'), JSON.stringify({ tokens: c.total_input_tokens || 0, size: c.context_window_size, pct: c.used_percentage, model: s.model && s.model.display_name, terminal: process.env.ORCA_TERMINAL_HANDLE }))
    }
  } catch {}

  let previous = ''
  try { previous = JSON.parse(readFileSync(join(__dirname, 'previous.json'), 'utf8')).command || '' } catch {}
  if (previous) {
    // Claude Code runs status lines with Git Bash on Windows, so the old one is run the same way.
    const bash = process.platform === 'win32' && [process.env.CLAUDE_CODE_GIT_BASH_PATH, process.env.EXEPATH && join(process.env.EXEPATH, 'bash.exe'), 'C:\\Program Files\\Git\\bin\\bash.exe'].find((p) => p && existsSync(p))
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const r = spawnSync(previous, { input, env, shell: bash || true, encoding: 'utf8', timeout: 5000, windowsHide: true })
    process.stdout.write(r.stdout || '')
    return
  }
  const short = (n) => (n >= 1e6 ? +(n / 1e6).toFixed(1) + 'M' : Math.round(n / 1000) + 'k')
  const parts = [(s.model && s.model.display_name) || 'Claude']
  if (c.total_input_tokens) parts.push(short(c.total_input_tokens) + (c.context_window_size ? ' / ' + short(c.context_window_size) : ''))
  if (typeof c.used_percentage === 'number') parts.push(Math.round(c.used_percentage) + ' %')
  console.log(parts.join(' · '))
})
