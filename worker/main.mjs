// Collects agent tool calls (hook agent.tool.after) and agent status (event agent.status.changed),
// derives the files each call touched and serves a graph model to the panel.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve as resolvePath } from 'node:path'
import { installStatusline, refreshStatusline, removeStatusline, statuslineByTerminal, statuslineContext, statuslineState } from './statusline.mjs'
import { outputText, llmText, clip, gitSummary } from './output.mjs'
import { changedSince, snapshot } from './changed.mjs'
import { committed, forgetAll, keepBefore, keptBefore, locate, textOf } from './diff.mjs'
import { scanCopilot } from './copilot.mjs'
import { reveal } from './reveal.mjs'

const MAX_CALLS = 2000
const MAX_PROMPT = 4000 // per prompt in the graph
const MAX_FULL_PROMPT = 200000 // per prompt in the turn dialog
const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'str_replace_editor', 'create', 'apply_patch', 'applypatch'])
const SEARCH_TOOLS = new Set(['glob', 'grep', 'ls', 'search', 'toolsearch'])
const READ_TOOLS = new Set(['read', 'view', 'cat'])
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'filename']

const asObject = (v) => {
  if (v && typeof v === 'object') return v
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v)
      return p && typeof p === 'object' ? p : { _text: v }
    } catch {
      return { _text: v }
    }
  }
  return {}
}

/** Files named in a tool input; mode is 'read' | 'write' | 'other'. */
export function filesOf(tool, rawInput) {
  const name = String(tool || '').toLowerCase()
  const input = asObject(rawInput)
  const found = new Set()
  for (const k of PATH_KEYS) if (typeof input[k] === 'string' && input[k]) found.add(input[k])
  if (Array.isArray(input.paths)) for (const p of input.paths) if (typeof p === 'string') found.add(p)
  // Codex-style patches: "*** Update File: a/b.ts"
  const text = typeof input._text === 'string' ? input._text : typeof input.input === 'string' ? input.input : typeof input.patch === 'string' ? input.patch : ''
  for (const m of text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) found.add(m[1].trim())
  // Glob/Grep/ls take a directory as "path": that is a search scope, not a touched file.
  if (SEARCH_TOOLS.has(name)) for (const f of [...found]) if (!/[^/\\]\.[A-Za-z0-9]{1,8}$/.test(f)) found.delete(f)
  let mode = 'other'
  if (WRITE_TOOLS.has(name)) mode = 'write'
  else if (READ_TOOLS.has(name)) mode = 'read'
  else if (found.size) mode = /write|edit|patch|create/.test(name) ? 'write' : 'read'
  return { files: [...found], mode }
}

const DELETE_CMDS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri'])
const MOVE_CMDS = new Set(['mv', 'move', 'move-item', 'mi'])

function tokenize(segment) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(segment))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/**
 * The single commands of a shell command: split at &&, ||, ;, | and line breaks, but not inside quotes.
 * Comments and the bodies of here-documents (bash <<EOF, PowerShell @'…'@) are text, not commands, and are dropped.
 */
export function segmentsOf(cmd) {
  const s = String(cmd || '').replace(/\r\n/g, '\n').replace(/@(['"])\n[\s\S]*?\n\1@/g, "''")
  const out = [], heredocs = []
  let cur = '', quote = ''
  const cut = () => { if (cur.trim()) out.push(cur.trim()); cur = '' }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < s.length) cur += c + s[++i]
      else { cur += c; if (c === quote) quote = '' }
      continue
    }
    const here = c === '<' && s[i - 1] !== '<' && /^<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(s.slice(i, i + 80))
    if (here) { heredocs.push(here[2]); cur += here[0]; i += here[0].length - 1 }
    else if (c === '"' || c === "'") { quote = c; cur += c }
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) { while (i + 1 < s.length && s[i + 1] !== '\n') i++ }
    else if ((c === '\\' || c === '`') && s[i + 1] === '\n' && /\s/.test(s[i - 1] ?? '')) i++ // line continuation
    else if (c === '\n') {
      cut()
      while (heredocs.length) {
        const end = heredocs.shift()
        while (i + 1 < s.length) {
          const next = s.indexOf('\n', i + 1), stop = next < 0 ? s.length : next
          const line = s.slice(i + 1, stop)
          i = stop
          if (line.trim() === end) break
        }
      }
    } else if (c === ';' || c === '|' || (c === '&' && s[i + 1] === '&')) { cut(); if (s[i + 1] === c) i++ }
    else cur += c
  }
  cut()
  return out
}

// PowerShell parameters whose next token is a value, not a path
const PS_VALUE_PARAMS = /^-(ErrorAction|ErrorVariable|WarningAction|InformationAction|Filter|Include|Exclude|Stream|Credential|Depth|OutVariable|OutBuffer)$/i

/** Paths named by rm/mv-style shell commands (also PowerShell and git rm/mv). op: 'delete' | 'move' | null. */
export function parseCommand(cmd) {
  const files = new Set()
  let op = null
  for (const segment of segmentsOf(cmd)) {
    const t = tokenize(segment)
    while (t.length && (/^(sudo|do|then|else)$/.test(t[0]) || /^\w+=/.test(t[0]))) t.shift()
    if (!t.length) continue
    const head = t[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    const git = head === 'git' ? (t[1] || '').toLowerCase() : ''
    let kind = null
    if (DELETE_CMDS.has(head) || git === 'rm') kind = 'delete'
    else if (MOVE_CMDS.has(head) || git === 'mv') kind = 'move'
    if (!kind) continue
    const args = t.slice(git ? 2 : 1)
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (PS_VALUE_PARAMS.test(arg)) { i++; continue }
      if (arg.startsWith('-') || /^\/[a-z]$/i.test(arg) || arg.includes('$') || arg.includes('|')) continue
      files.add(arg)
    }
    op = op === 'delete' || kind === 'delete' ? 'delete' : 'move'
  }
  return { op, files: [...files] }
}

/**
 * The files a delete or move reports in its output (rm -v, mv -v, git rm, Remove-Item -Verbose). This finds the
 * names of loops, variables and patterns, which the command text does not hold.
 */
export function filesInOutput(op, output) {
  const text = typeof output === 'string' ? output : String(output?.stdout ?? '') + '\n' + String(output?.stderr ?? '')
  const patterns = op === 'delete'
    ? [/^removed (?:directory )?['‘](.+)['’]$/, /^rm '(.+)'$/, /^VERBOSE: .*"Remove (?:File|Directory)" on target "(.+)"\.$/]
    : [/^(?:renamed |copied )?['‘](.+?)['’] -> ['‘](.+)['’]$/]
  const files = new Set()
  for (const line of text.split(/\r?\n/)) for (const re of patterns) for (const f of re.exec(line.trim())?.slice(1) ?? []) files.add(f)
  return [...files]
}

/** The names from the command plus those from its output; a pattern gives way to the names it stood for. */
const withOutput = (op, files, output) => {
  const found = op ? filesInOutput(op, output) : []
  return found.length ? [...new Set([...files.filter((f) => !/[*?]/.test(f)), ...found])] : files
}

/** The folder a command changes to before it does anything ("cd x && git add y"): the names after it are relative to it. */
export function leadingDir(cmd) {
  const m = /^\s*(?:cd|pushd|Set-Location)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\r?\n)/i.exec(cmd ?? '')
  const dir = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  return /[$~%`*?]/.test(dir) || dir === '.' || dir === '-' ? '' : dir
}

const COPY_CMDS = new Set(['cp', 'copy', 'copy-item', 'cpi'])
// A quoted string (kept as it is), or a redirection to a file: > >> 2> &> and its target. Not ->, => or 2>&1.
const REDIRECT_RE = /("(?:\\.|[^"\\])*"|'[^']*')|(?<![-=<>])(?:\d|&)?>>?(?![&=>(])\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g
// Not a file, or a name that only the shell knows
const noFile = (f) => !f || /[$%`*?{}]/.test(f) || f.startsWith('-') || /^\d+$/.test(f) || /^(\/dev\/.*|nul)$/i.test(f)
const baseName = (f) => f.replace(/^.*[\\/]/, '')

/** The files a single shell command writes by name: redirection targets and the destination of a copy. */
export function writtenBy(segment) {
  const files = new Set()
  const rest = segment.replace(REDIRECT_RE, (all, quoted, target) => {
    if (quoted) return all
    const f = target.replace(/^(["'])(.*)\1$/, '$2')
    if (!noFile(f)) files.add(f)
    return ' '
  })
  const t = tokenize(rest)
  while (t.length && (/^(sudo|do|then|else)$/.test(t[0]) || /^\w+=/.test(t[0]))) t.shift()
  if (!COPY_CMDS.has((t[0] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''))) return [...files]
  const names = []
  let dest = null
  for (let i = 1; i < t.length; i++) {
    const a = t[i]
    // A copy of a whole folder names no single file.
    if (/^-[dfilnpuv]*[aRr][adfilnpRruv]*$/.test(a) || /^(--recursive|--archive|-Recurse)$/i.test(a)) return [...files]
    if (/^-Destination$/i.test(a)) dest = t[++i] ?? null
    else if (PS_VALUE_PARAMS.test(a)) i++
    else if (!a.startsWith('-') && !/^\/[a-z]$/i.test(a) && !a.startsWith('<')) names.push(a)
  }
  if (dest === null && names.length > 1) dest = names.pop()
  if (dest === null) return [...files]
  // "cp a.txt docs" and "cp a b docs/" copy into a folder.
  const folder = names.length > 1 || /([\\/]|^\.{1,2})$/.test(dest) || (!baseName(dest).includes('.') && /.\.\w+$/.test(baseName(names[0] ?? '')))
  for (const f of folder ? names.map((n) => dest.replace(/[\\/]+$/, '') + '/' + baseName(n)) : [dest]) if (!noFile(f)) files.add(f)
  return [...files]
}

/** One part per kind of operation in a compound shell command (e.g. a script run plus an rm), and per git subcommand. */
export function splitCommand(cmd) {
  const parts = []
  const add = (part, text) => {
    const prev = parts.find((x) => x.key === part.key)
    if (prev) prev.files = [...new Set([...prev.files, ...part.files])]
    else parts.push({ ...part, text })
  }
  for (const text of segmentsOf(cmd)) {
    const p = parseCommand(text)
    let part = null
    if (p.op) part = { key: p.op, op: p.op, k: null, git: null, url: null, files: p.files, mode: 'write' }
    else {
      const c = classifyCommand(text)
      if (c) part = { key: c.k === 'git' ? 'git ' + c.git : c.k, op: null, k: c.k, git: c.git ?? null, url: c.url ?? null, files: c.files, mode: c.mode }
    }
    if (part) add(part, text)
    const written = writtenBy(text)
    if (written.length) add({ key: 'write', op: null, k: null, git: null, url: null, files: written, mode: 'write' }, text)
  }
  return parts
}

const EXT_RE = /[^/\\]\.[A-Za-z0-9]{1,8}$/
const SCRIPT_EXT = /\.(sh|bash|zsh|ps1|py|js|mjs|cjs|ts|bat|cmd|rb|pl|php)$/i
const INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'python', 'python3', 'py', 'node', 'pwsh', 'powershell', 'ruby', 'perl', 'deno', 'bun', 'tsx', 'php', 'cmd'])
const SKIP_HEADS = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'echo', 'true', 'source', 'clear', 'cls'])
const WEB_HEADS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod'])
// Git commands that can alter files on disk. "add" and "commit" only record them, so they do not mark a file as changed.
const GIT_WRITE = new Set(['restore', 'checkout', 'stash', 'reset', 'switch'])
const GIT_VALUE_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--author', '--date'])

/** Recognises git calls, web requests and script runs in a shell command. k: 'git' | 'web' | 'script'. */
export function classifyCommand(cmd) {
  for (const segment of segmentsOf(cmd)) {
    const t = tokenize(segment)
    while (t.length && (/^(sudo|do|then|else)$/.test(t[0]) || /^\w+=/.test(t[0]))) t.shift()
    if (!t.length) continue
    const head = t[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    if (SKIP_HEADS.has(head)) continue
    if (head === 'git') {
      let i = 1
      while (i < t.length && t[i].startsWith('-')) i += t[i] === '-C' || t[i] === '-c' ? 2 : 1
      const sub = (t[i] || '').toLowerCase()
      if (!sub) return { k: 'git', git: '', files: [], mode: 'other' }
      const files = new Set()
      let dd = false
      for (let j = i + 1; j < t.length; j++) {
        const a = t[j]
        if (a === '--') { dd = true; continue }
        if (GIT_VALUE_FLAGS.has(a)) { j++; continue }
        if (a.startsWith('-') || a.includes('$')) continue
        if (dd || (['add', 'restore', 'blame', 'commit'].includes(sub) && EXT_RE.test(a))) files.add(a)
      }
      return { k: 'git', git: sub, files: [...files], mode: GIT_WRITE.has(sub) ? 'write' : 'read' }
    }
    if (WEB_HEADS.has(head)) return { k: 'web', url: t.find((x) => /^https?:\/\//i.test(x)) || null, files: [], mode: 'other' }
    if (INTERPRETERS.has(head)) {
      const f = t.slice(1).find((x) => !x.startsWith('-') && SCRIPT_EXT.test(x))
      if (f) return { k: 'script', files: [f], mode: 'read' }
      continue
    }
    if (/^\.{1,2}[/\\]/.test(t[0]) || SCRIPT_EXT.test(t[0])) return { k: 'script', files: SCRIPT_EXT.test(t[0]) ? [t[0]] : [], mode: 'read' }
    if (/^(npm|pnpm|yarn|bun)$/.test(head) && /^(run|start|test|build)$/.test(t[1] || '')) return { k: 'script', files: [], mode: 'other' }
    if (/^(make|just|task)$/.test(head)) return { k: 'script', files: [], mode: 'other' }
  }
  return null
}

// Claude Code keeps every subagent's transcript next to the session: <project>/<session>/subagents/agent-<id>.{jsonl,meta.json}.
// The meta file names the Agent tool call that spawned it (toolUseId), and the transcript holds the tool_use ids of the subagent's own
// calls, which are the same ids the hook reports as callId. That gives an exact parent/child mapping.
const projectDir = (wsRoot) => join(homedir(), '.claude', 'projects', wsRoot.replace(/[^A-Za-z0-9]/g, '-'))
const subFileCache = new Map() // jsonl path -> { sig, info }
const subScanCache = new Map() // project dir -> { at, subs }
async function scanSubagents(wsRoot) {
  const projDir = projectDir(wsRoot)
  const hit = subScanCache.get(projDir)
  if (hit && Date.now() - hit.at < 2000) return hit.subs
  const subs = []
  try {
    for (const s of await readdir(projDir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue
      const dir = join(projDir, s.name, 'subagents')
      let names
      try { names = await readdir(dir) } catch { continue }
      for (const n of names.filter((x) => x.endsWith('.meta.json'))) {
        const jsonl = join(dir, n.replace(/\.meta\.json$/, '.jsonl'))
        try {
          const st = await stat(jsonl), sig = st.mtimeMs + ':' + st.size
          let c = subFileCache.get(jsonl)
          if (!c || c.sig !== sig) {
            const meta = JSON.parse(await readFile(join(dir, n), 'utf8'))
            const text = await readFile(jsonl, 'utf8')
            const ids = new Set([...text.matchAll(/"id":"(toolu_[A-Za-z0-9_]+)"/g)].map((m) => m[1]))
            // This Claude Code version has no `finished` in the meta file; the transcript ends with an end_turn answer instead.
            const stops = [...text.matchAll(/"stop_reason":"([a-z_]+)"/g)]
            const ended = stops.length > 0 && stops[stops.length - 1][1] === 'end_turn'
            c = { sig, info: { agentId: n.replace(/^agent-|\.meta\.json$/g, ''), parentCallId: meta.toolUseId ?? null, description: meta.description ?? '', type: meta.agentType ?? '', finished: meta.finished === true || ended, ids: [...ids], updated: st.mtimeMs } }
            subFileCache.set(jsonl, c)
          }
          subs.push(c.info)
        } catch {}
      }
    }
  } catch {}
  subScanCache.set(projDir, { at: Date.now(), subs })
  return subs
}

/**
 * Which prompt led to which tool call, from the lines of a Claude Code session file. Only what a person typed
 * counts: tool results, notifications and injected notes are "user" entries as well.
 */
// Claude Code commands answered by the CLI itself: they clear, configure or show things and are no turn of the agent.
const LOCAL_COMMANDS = new Set(['/clear', '/compact', '/model', '/config', '/help', '/cost', '/status', '/login', '/logout', '/permissions', '/exit', '/doctor', '/memory', '/theme', '/vim', '/bug', '/ide', '/resume', '/context'])

export function humanPrompts(text) {
  const turns = []
  let cur = null
  for (const line of String(text).split('\n')) {
    let e
    try { e = JSON.parse(line) } catch { continue }
    const content = e.message?.content
    if (e.type === 'user' && !e.isMeta && !e.isSidechain && !e.isCompactSummary) {
      if (e.origin && e.origin.kind !== 'human') continue
      let t = typeof content === 'string' ? content : Array.isArray(content) && !content.some((b) => b.type === 'tool_result') ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : ''
      const command = /<command-name>([^<]*)<\/command-name>/.exec(t)
      if (command && LOCAL_COMMANDS.has(command[1].trim())) { cur = null; continue } // not work of the agent: no turn
      if (command) t = `${command[1]} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1] ?? ''}`
      else if (!e.origin && /^\s*(<|\[Request interrupted)/.test(t)) continue
      if (t.trim()) {
        const last = turns[turns.length - 1]
        cur = { text: t.trim().slice(0, MAX_FULL_PROMPT), t: Date.parse(e.timestamp) || last?.t || 0, ids: [] }
        turns.push(cur)
      }
    } else if (e.type === 'assistant' && cur && Array.isArray(content)) {
      for (const b of content) if (b.type === 'tool_use' && b.id) cur.ids.push(b.id)
    }
  }
  return turns
}

const byCallOf = (turns) => new Map(turns.flatMap((p) => p.ids.map((id) => [id, p.text])))

/** Which prompt led to which tool call. */
export function promptsByCall(text) {
  return byCallOf(humanPrompts(text))
}

/** Tokens in context and model after the last answer of a Claude Code session file (not counting subagents). */
export function contextOf(text) {
  const lines = String(text).split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue
    let e
    try { e = JSON.parse(lines[i]) } catch { continue }
    const u = e.message?.usage
    if (e.type !== 'assistant' || e.isSidechain || !u) continue
    const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    if (tokens) return { tokens, model: e.message.model ?? '' }
  }
  return null
}

const promptCache = new Map() // session file -> { sig, id, byCall, context }
/** Prompts and context of the sessions of one workspace; session files last written before "since" cannot hold them. */
async function scanPrompts(wsRoot, since) {
  const dir = projectDir(wsRoot), found = []
  try {
    for (const n of (await readdir(dir)).filter((x) => x.endsWith('.jsonl'))) {
      try {
        const file = join(dir, n), st = await stat(file)
        if (st.mtimeMs < since) continue
        const sig = st.mtimeMs + ':' + st.size
        let c = promptCache.get(file)
        if (!c || c.sig !== sig) {
          const text = await readFile(file, 'utf8')
          const turns = humanPrompts(text)
          c = { sig, id: n.slice(0, -6), turns, byCall: byCallOf(turns), context: contextOf(text) }
          promptCache.set(file, c)
        }
        found.push(c)
      } catch {}
    }
  } catch {}
  return found
}

const norm = (p) => String(p).replace(/\\/g, '/')

/** Copilot CLI's shell tool reports a failed command as a normal result whose text ends with "<shellId: 0 completed with exit code 1>". */
const failedShell = (out) => {
  const m = /exit code (-?\d+)>\s*$/.exec(String(llmText(out) ?? ''))
  return !!m && m[1] !== '0'
}

const isAbsolute = (p) => /^([a-z]:|\/)/i.test(p)

/**
 * Shell commands name files relative to their folder ("math.js"), file tools use full paths. A relative name is
 * replaced by the full path recorded in the same workspace, but only if exactly one path ends with it.
 */
export function resolvePaths(calls, windows = process.platform === 'win32') {
  // Git Bash writes D:\x as /d/x.
  const clean = (p) => (windows ? p.replace(/^\/([a-z])\//i, (_, d) => d.toUpperCase() + ':/') : p).replace(/^(\.\/)+/, '')
  const fold = (p) => (windows ? p.toLowerCase() : p)
  const full = new Map() // workspace -> Map(folded path -> path)
  for (const c of calls) {
    for (const f of c.files.map(clean)) {
      if (!isAbsolute(f)) continue
      if (!full.has(c.ws)) full.set(c.ws, new Map())
      full.get(c.ws).set(fold(f), f)
    }
  }
  const resolve = (ws, file) => {
    const f = clean(file)
    const known = full.get(ws)
    if (!known) return f
    if (isAbsolute(f)) return known.get(fold(f))
    const tail = '/' + fold(f)
    const hits = [...known].filter(([key]) => key.endsWith(tail))
    return hits.length === 1 ? hits[0][1] : f
  }
  return calls.map((c) => (c.files.length ? { ...c, files: [...new Set(c.files.map((f) => resolve(c.ws, f)))] } : c))
}

// A workspace id is "<project id>::<path>"; every workspace of a project shares the first part. Orca calls a
// folder workspace only "folder:<id>": the worker adds its path, and orcaId takes it off again for Orca.
export const projectOf = (workspaceId) => (workspaceId ? String(workspaceId).split('::')[0] : null)
/** What a workspace id counts as: itself (one worktree) or its whole project. */
export const scopeOf = (workspaceId, scope) => (scope === 'project' ? projectOf(workspaceId) : workspaceId || null)

// Orca names an editor tab after its file, so this file name is the tab's title.
export const TAB_FILE = 'Agent.graph'
// The diff tabs need files too; they only name a comparison, the texts stay with the plugin.
export const DIFF_DIR = '.agent-graph'

/** Keeps the tab file out of `git status` in every worktree of the repository, via .git/info/exclude. */
export async function ignoreTabFile(root) {
  let gitDir = join(root, '.git')
  try {
    if (!(await stat(gitDir)).isDirectory()) {
      // A linked worktree: .git is a file naming its own git folder, which names the shared one.
      gitDir = resolvePath(root, (await readFile(gitDir, 'utf8')).replace(/^gitdir:\s*/, '').trim())
      gitDir = resolvePath(gitDir, (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '.')).trim())
    }
  } catch {
    return // not a repository
  }
  const file = join(gitDir, 'info', 'exclude')
  const cur = await readFile(file, 'utf8').catch(() => '')
  const lines = cur.split(/\r?\n/)
  const missing = [TAB_FILE, DIFF_DIR + '/'].filter((x) => !lines.includes(x))
  if (!missing.length) return
  await mkdir(join(gitDir, 'info'), { recursive: true })
  await writeFile(file, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + '# Agent Graph tabs\n' + missing.join('\n') + '\n')
}

// Agent status hooks are an Orca setting; while they are off, no tool call reaches a plugin. The plugin API
// has no call for it, so this asks the Orca CLI in resources/bin/. Where the worker runs differs between
// installations: on Orca's own runtime in resources/runtime/<name>/, or on the Orca app executable itself,
// which has resources/ next to it.
export function cliPath(execPath = process.execPath, platform = process.platform, exists = existsSync) {
  const name = platform === 'win32' ? 'orca.exe' : platform === 'darwin' ? 'orca' : 'orca-ide'
  const fromRuntime = join(dirname(execPath), '..', '..', 'bin', name)
  const fromApp = join(dirname(execPath), platform === 'darwin' ? '../Resources' : 'resources', 'bin', name)
  return exists(fromApp) ? fromApp : fromRuntime
}

function orcaHooks(action) {
  return new Promise((done, fail) => {
    execFile(cliPath(), ['agent', 'hooks', action, '--json'], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      try {
        const reply = JSON.parse(stdout)
        if (reply.ok === false) return fail(new Error(reply.error?.message ?? 'orca reported an error'))
        done(reply.result)
      } catch {
        fail(err ?? new Error('unreadable answer from the Orca CLI'))
      }
    })
  })
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  // Kept in memory only: the graph starts empty whenever Orca (or the plugin) starts.
  let calls = []
  orca.storage.set('calls', []).catch(() => {}) // drop what earlier versions saved
  const agents = new Map() // paneKey -> {paneKey, terminalId, title, state, workspaceId, sessionId, updated}
  const turnOf = new Map() // terminalId -> current turn number
  const stateOf = new Map() // terminalId -> last state of the agent itself, without its background work
  const outcomes = new Map() // "terminalId:turn" -> how the turn ended, in Orca's words (success, failure, cancellation, ...)
  let notify = (await orca.storage.get('notify')) === true // desktop notification when an agent needs the user
  let postTimer

  const inView = (ws, view) => view.id !== null && scopeOf(ws, view.scope) === view.id
  // The panel names a Git worktree "identity:…", tool calls name it "<project id>::<path>". Translate the former,
  // and give a folder workspace the same form.
  const aliases = new Map()
  const short = (id) => id.startsWith('identity:') || (id.startsWith('folder:') && !id.includes('::'))
  const orcaId = (id) => (id?.startsWith('folder:') ? id.split('::')[0] : id)
  const callId = async (workspaceId) => {
    if (!short(String(workspaceId || ''))) return workspaceId
    if (!aliases.has(workspaceId)) {
      try {
        const { workspaces } = await orca.host.call('workspace.list', {})
        for (const w of workspaces) if (short(w.id)) aliases.set(w.id, `${w.projectId ?? w.id}::${w.path}`)
      } catch (e) {
        orca.log(`workspace.list failed: ${e instanceof Error ? e.message : e}`)
      }
    }
    return aliases.get(workspaceId) ?? workspaceId
  }
  // Calls and agents arrive with the short id of a folder workspace.
  const settle = async () => {
    for (const ws of new Set([...calls.map((c) => c.ws), ...[...agents.values()].map((a) => a.workspaceId)])) await callId(ws)
    calls = calls.map((c) => (aliases.has(c.ws) ? { ...c, ws: aliases.get(c.ws) } : c))
    for (const [key, a] of agents) if (aliases.has(a.workspaceId)) agents.set(key, { ...a, workspaceId: aliases.get(a.workspaceId) })
  }
  // In a project without Git, Orca gives the panel no workspace id, only the name and the terminals: what the
  // panel does not pass comes from the worker's own context. That has the id of the workspace in front; a second
  // window is found by its terminals, else by the name, if only one folder has it.
  const workspaceOf = async ({ workspaceId, terminals, name } = {}) => {
    if (workspaceId) return callId(workspaceId)
    try {
      const context = await orca.host.call('workspace.readContext', {})
      const ids = new Set(Array.isArray(terminals) ? terminals : (context?.terminals ?? []).map((t) => t.id))
      name ??= context?.displayName
      if (context?.workspaceId && (ids.size ? context.terminals?.some((t) => ids.has(t.id)) : context.displayName === name)) return callId(context.workspaceId)
      const known = calls.find((c) => c.ws && ids.has(c.term))?.ws ?? [...agents.values()].find((a) => a.workspaceId && ids.has(a.terminalId))?.workspaceId
      if (known) return callId(known)
      const named = (await orca.host.call('workspace.list', {})).workspaces.filter((w) => w.kind === 'folder' && w.name === name)
      return named.length === 1 ? callId(named[0].id) : null
    } catch (e) {
      orca.log(`no workspace for the panel: ${e instanceof Error ? e.message : e}`)
      return null
    }
  }
  const viewOf = async ({ workspaceId, scope }) => {
    await settle()
    return { id: scopeOf(await callId(workspaceId), scope), scope }
  }
  const changed = () => {
    if (postTimer) return
    postTimer = setTimeout(() => {
      postTimer = undefined
      orca.panels.post('graph.changed', { at: Date.now() })
    }, 400)
  }

  /** The cards of one tool call. Before the call there is no output yet. */
  const recordsOf = (event) => {
    let { files, mode } = filesOf(event.tool, event.input)
    const input = asObject(event.input)
    const tl = String(event.tool || '').toLowerCase()
    const command = typeof input.command === 'string' ? input.command : null
    // A shell command that does several kinds of things (script + rm) becomes one card per kind.
    const parts = command && !files.length ? splitCommand(command) : []
    // Written files are only found by the split, so it counts also when it is the only part.
    if (parts.length < 2 && parts[0]?.key !== 'write') parts.length = 0
    let k = null, git = null, webUrl = null, op = null
    if (!parts.length) {
      if (command && !files.length) {
        const parsed = parseCommand(command)
        const named = withOutput(parsed.op, parsed.files, event.output)
        if (named.length) { files = named; mode = 'write'; op = parsed.op }
      }
      if (tl.startsWith('mcp__')) k = 'mcp'
      else if (tl === 'skill') k = 'skill'
      else if (command && !op) {
        const cl = classifyCommand(command)
        if (cl) {
          k = cl.k; git = cl.git ?? null; webUrl = cl.url ?? null
          if (!files.length && cl.files.length) { files = cl.files; mode = cl.mode }
        }
      }
    }
    const term = event.terminalId ?? null
    if (term && !turnOf.has(term)) turnOf.set(term, 1)
    const out = event.output
    const dir = leadingDir(command)
    const inDir = (f) => (dir && !isAbsolute(norm(f)) && !f.startsWith('~') ? dir + '/' + norm(f).replace(/^(\.\/)+/, '') : norm(f))
    const base = {
      t: Date.now(),
      agent: event.agent,
      ws: event.workspaceId ?? null,
      term,
      tool: event.tool,
      turn: term ? turnOf.get(term) : 1,
      // Claude Code and Copilot CLI report a failed call as the bare error text (MCP tools may answer with text); Copilot's shell tool
      // answers with text either way and ends it with the exit code.
      err: typeof out === 'string' ? (event.agent === 'claude' || event.agent === 'copilot') && !tl.startsWith('mcp__') : !!(out && (out.is_error || out.isError || out.error || (event.agent === 'copilot' && failedShell(out))))
    }
    // The whole command and its output, sent to the panel only when a card is opened (call.output).
    const printed = command && out !== undefined ? clip(outputText(out)) : ''
    const shell = command ? { full: clip(command), out: printed } : {}
    const summary = (git, segment, files) => (git == null ? {} : { sum: gitSummary({ sub: git, segment, command, output: printed, files, failed: base.err }).slice(0, 200) })
    if (parts.length) {
      return parts.map((pt, i) => {
        const named = withOutput(pt.op, pt.files, out).map(inDir)
        return { ...base, ...shell, ...(pt.key === 'write' ? { writes: true } : {}), ...summary(pt.git, pt.text, named), callId: event.callId ? (i ? event.callId + '#' + (i + 1) : event.callId) : null, files: named, mode: pt.mode, op: pt.op, cmd: pt.text.slice(0, 200), k: pt.k, git: pt.git, arg: pt.url }
      })
    }
    return [{
      ...shell,
      ...summary(git, segmentsOf(command).find((x) => /(^|\s)git(\.exe)?\s/.test(x)) ?? '', files.map(inDir)),
      ...base,
      // Copilot CLI answers with { resultType, textResultForLlm } instead of a typed object.
      created: !!(out && typeof out === 'object' && (out.type === 'create' || (event.agent === 'copilot' && /^(Created file|Added \d+ file)/.test(llmText(out) ?? '')))),
      callId: event.callId ?? null,
      // File tools name full paths, so only the names taken from a command change.
      files: files.map(inDir),
      mode,
      op,
      cmd: command ? command.slice(0, 200) : null,
      k,
      git,
      arg: (k === 'skill' ? [[input.skill ?? input.name, input.args].filter((x) => typeof x === 'string' && x).join(' ')] : k === 'web' ? [webUrl] : [input.pattern, input.query, input.url, input.uri, input.description, ...(k === 'mcp' ? Object.values(input).filter((v) => typeof v === 'string') : [])]).find((v) => typeof v === 'string' && v)?.slice(0, 300) ?? null
    }]
  }

  const trim = () => { if (calls.length > MAX_CALLS) calls = calls.slice(-MAX_CALLS) }
  const isCall = (c, id) => c.callId === id || c.callId?.startsWith(id + '#')

  const rootOfWs = (ws) => norm(ws?.split('::')[1] ?? '').replace(/\/+$/, '')
  const fullPath = (file, root) => {
    const p = process.platform === 'win32' ? file.replace(/^\/([a-z])\//i, (_, d) => d.toUpperCase() + ':/') : file
    return isAbsolute(p) ? p : root ? root + '/' + p : null
  }
  // Returns nothing, so that the hook lets the call pass.
  const keepChanged = async (records, where) => {
    for (const c of records) {
      if (c.mode !== 'write') continue
      for (const f of c.files) {
        const root = rootOfWs(await callId(c.ws))
        const found = isAbsolute(f) || !root ? null : await locate(root, f)
        const full = fullPath(found?.file ?? f, root)
        if (full) await keepBefore(full)
      }
      // A shell command does not say whether its file is new, so look before it runs.
      if (c.writes) {
        const from = where ? (await where).from : rootOfWs(await callId(c.ws))
        const paths = c.files.map((f) => (f.startsWith('~') ? null : fullPath(f, from)))
        if (paths.length && paths.every((x) => x && !existsSync(x))) c.created = true
      }
    }
  }

  // Shell commands also write files they do not name (a script, sed -i, an office app): the folder is compared
  // before and after the call.
  const snapshots = new Map() // callId -> the folder before the call
  // A cd stays in the agent's shell while it is inside the workspace, so later commands name no folder.
  const cwdOf = new Map() // terminalId -> the folder its shell is in
  const foldersOf = async (event, command) => {
    const root = rootOfWs(await callId(event.workspaceId ?? null))
    const from = cwdOf.get(event.terminalId) ?? root
    const dir = leadingDir(command)
    const to = dir && !dir.startsWith('~') ? fullPath(dir, from) : null
    const cwd = to ? posix.normalize(to).replace(/\/+$/, '') : from
    const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
    if (event.terminalId && root) cwdOf.set(event.terminalId, (fold(cwd) + '/').startsWith(fold(root) + '/') ? cwd : root)
    return { root, from, cwd }
  }
  // The workspace and the shell's folder, which git may not list from above (ignored, or a repository of its own).
  const look = async (where) => {
    const { root, cwd } = await where
    return Promise.all([...new Set([root, cwd])].filter(Boolean).map((folder) => snapshot(folder)))
  }
  /** Adds what changed on disk to the cards of a finished call. */
  const addChanged = async (event, records, before, where) => {
    const each = await Promise.all(((await before) ?? []).map(changedSince))
    const found = { files: [...new Set(each.flatMap((x) => x.files))], created: [...new Set(each.flatMap((x) => x.created))] }
    if (!found.files.length) return
    const { from } = await where
    const key = (f) => {
      const full = fullPath(f, from) ?? f
      return process.platform === 'win32' ? full.toLowerCase() : full
    }
    // Files that this call's cards already name as written, or a file tool that ran meanwhile.
    const start = records[0].t // of the call: it keeps the time of the hook before it
    const claimed = new Set(calls.filter((c) => c.mode === 'write' && (records.includes(c) || (!c.cmd && (c.run || c.t + (c.ms ?? 0) > start)))).flatMap((c) => c.files.map(key)))
    const files = found.files.filter((f) => !claimed.has(key(f)))
    const last = calls.indexOf(records[records.length - 1])
    if (!files.length || last < 0) return
    const created = found.created.filter((f) => files.includes(f))
    let card = records.find((c) => c.mode === 'write' && !c.op) ?? (records.length === 1 && !records[0].files.length && (!records[0].k || records[0].k === 'script') ? records[0] : null)
    if (!card) {
      // Orca only passes on JSON, so a summary is left out and not set to undefined.
      const { sum, ...first } = records[0]
      card = { ...first, callId: event.callId + '#' + (records.length + 1), files: [], op: null, k: null, git: null, arg: null, writes: false, created: false }
      calls.splice(last + 1, 0, card)
    }
    // Full names, so that the list of new files matches them.
    const named = card.files.map((f) => fullPath(f, from) ?? f)
    const all = [...new Set([...(card.created === true ? named : []), ...created])]
    Object.assign(card, { files: [...named, ...files], mode: 'write', created: all.length ? all : false })
    changed()
  }

  // Claude Code waits for this hook: only note the call and return nothing, which lets it pass.
  orca.hooks.on('agent.tool.before', (event) => {
    try {
      if (!event.callId) return // without an id the end of the call could not be matched
      const records = recordsOf(event)
      const running = records.map((c) => ({ ...c, err: false, run: true }))
      calls.push(...running)
      trim()
      changed()
      // The tool waits for this hook, so the files still have their old text.
      const command = asObject(event.input).command
      if (typeof command !== 'string') return keepChanged(running)
      const where = foldersOf(event, command)
      const before = look(where).catch(() => null)
      snapshots.set(event.callId, { before, where })
      if (snapshots.size > 50) snapshots.delete(snapshots.keys().next().value)
      return Promise.all([keepChanged(running, where), before]).then(() => {})
    } catch (e) {
      orca.log(`hook failed: ${e instanceof Error ? e.message : e}`)
    }
  })

  orca.hooks.on('agent.tool.after', (event) => {
    try {
      let records = recordsOf(event)
      const at = event.callId ? calls.findIndex((c) => (c.run || c.unfinished) && isCall(c, event.callId)) : -1
      if (at < 0) calls.push(...records)
      else {
        // The finished call takes the place of the running one and keeps its start, turn and order.
        const { t, turn } = calls[at], ms = Date.now() - t
        const made = new Set(calls.filter((c) => c.writes && c.created).map((c) => c.callId))
        records = records.map((c) => ({ ...c, t, turn, ms, ...(made.has(c.callId) && !c.err ? { created: true } : {}) }))
        calls = [...calls.slice(0, at), ...records, ...calls.slice(at).filter((c) => !isCall(c, event.callId))]
      }
      trim()
      changed()
      const kept = event.callId ? snapshots.get(event.callId) : null
      if (!kept) return
      snapshots.delete(event.callId)
      return addChanged(event, records, kept.before, kept.where).catch((e) => orca.log(`looking for changed files failed: ${e instanceof Error ? e.message : e}`))
    } catch (e) {
      orca.log(`hook failed: ${e instanceof Error ? e.message : e}`)
    }
  })

  const sessionsOf = new Map() // terminalId -> ids of the sessions an agent ran (a new one after /clear)
  const pendingDone = new Map() // terminalId -> timer of a "done" that may only be a subagent finishing
  const subRunning = (term) => calls.some((c) => c.term === term && c.agent === 'copilot' && c.run && /^(agent|task)$/i.test(c.tool))

  orca.events.on('agent.status.changed', (event) => {
    let e = event
    if (e.terminalId) {
      clearTimeout(pendingDone.get(e.terminalId))
      pendingDone.delete(e.terminalId)
      if (e.sessionId) sessionsOf.set(e.terminalId, new Set([...(sessionsOf.get(e.terminalId) ?? []), e.sessionId]))
      // Copilot CLI reports "done" when a subagent finishes, while the main agent goes on. Wait for what follows before ending the turn.
      if (e.state === 'done' && subRunning(e.terminalId)) {
        pendingDone.set(e.terminalId, setTimeout(() => { pendingDone.delete(event.terminalId); onStatus(event) }, 6000))
        e = { ...e, state: 'working', mainAgent: e.mainAgent && { ...e.mainAgent, state: 'working' } }
      }
    }
    onStatus(e)
  })

  const onStatus = (e) => {
    // Orca says "working" as long as a background shell or subagent of an agent runs, also after the agent has
    // answered and waits for the next prompt. Turns follow the agent itself.
    const needs = (x) => x === 'blocked' || x === 'waiting'
    const own = needs(e.state) ? e.state : (e.mainAgent?.state ?? e.state)
    if (e.terminalId) {
      const prev = stateOf.get(e.terminalId)
      // A new turn starts when an agent goes to work after finishing (or first being seen); resuming after a question is the same turn.
      if (own === 'working' && prev !== 'working' && !needs(prev)) {
        turnOf.set(e.terminalId, (turnOf.get(e.terminalId) ?? 0) + 1)
      }
      if (notify && needs(e.state) && !needs(prev)) {
        orca.host.call('notifications.show', { title: 'Agent needs you', body: (e.title || 'An agent') + ' is waiting for your input.' }).catch((err) => orca.log('notify failed: ' + (err instanceof Error ? err.message : err)))
      }
      stateOf.set(e.terminalId, own)
      // A call still open when the agent stops was never carried out (refused, interrupted).
      if (e.state === 'done' || (own === 'done' && prev !== 'done')) calls = calls.map((c) => (c.run && c.term === e.terminalId ? { ...c, run: false, unfinished: true } : c))
      const outcome = e.mainAgent?.outcome
      if (own === 'done' && outcome) outcomes.set(e.terminalId + ':' + (turnOf.get(e.terminalId) ?? 1), outcome)
    }
    agents.set(e.paneKey, {
      paneKey: e.paneKey,
      terminalId: e.terminalId ?? null,
      title: e.title ?? null,
      state: e.state,
      answered: own === 'done' && e.state === 'working',
      workspaceId: e.workspaceId ?? null,
      sessionId: e.sessionId ?? null,
      updated: e.receivedAt ?? Date.now()
    })
    changed()
  }

  /** The agents whose terminal is open right now, also those that have not done anything yet. null: Orca does not say. */
  const openAgents = async (view, workspaceId) => {
    if (view.id === null) return []
    const list = async (params, workspaceId) => (await orca.host.call('agents.list', params)).agents
      .filter((a) => a.terminalId && a.agent)
      .map((a) => ({ terminalId: a.terminalId, agent: a.agent, state: a.state, workspaceId }))
    try {
      if (view.scope !== 'project') return await list({ workspaceId: orcaId(workspaceId) }, view.id) // as the panel names it
      const { workspaces } = await orca.host.call('workspace.list', {})
      const each = await Promise.all(workspaces.filter((w) => (w.projectId ?? w.id) === view.id).map(async (w) => list({ workspaceId: w.id }, await callId(w.id))))
      return each.flat()
    } catch (e) {
      orca.log(`agents.list failed: ${e instanceof Error ? e.message : e}`)
      return null
    }
  }

  // The graph carries each prompt cut short; the whole text is kept here for the turn dialog.
  const fullPrompts = new Map() // callId -> prompt
  const promptIndex = (prompts, callId, text) => {
    fullPrompts.delete(callId)
    fullPrompts.set(callId, text)
    if (fullPrompts.size > MAX_CALLS) fullPrompts.delete(fullPrompts.keys().next().value)
    const short = text.slice(0, MAX_PROMPT)
    if (!prompts.includes(short)) prompts.push(short)
    return prompts.indexOf(short)
  }
  orca.panels.handle('prompt.read', async (input) => {
    const { ids } = asObject(input)
    const texts = (Array.isArray(ids) ? ids : []).map((id) => fullPrompts.get(String(id).split('#')[0])).filter(Boolean)
    return { prompts: [...new Set(texts)] }
  })

  orca.panels.handle('graph.read', async (input) => {
    const { sinceMs, scope, ...asked } = asObject(input)
    const workspace = await workspaceOf(asked), workspaceId = asked.workspaceId ?? workspace
    const view = await viewOf({ workspaceId: workspace, scope })
    const cutoff = sinceMs ? Date.now() - Number(sinceMs) : 0
    // Resolve over all calls first: the full path may be older than the time window.
    let list = resolvePaths(calls).filter((c) => c.t >= cutoff && inView(c.ws, view))
    // The prompt behind each call, sent once and referred to by its index.
    const rootOf = (c) => (c.ws?.split('::')[1] ?? '').replace(/[\\/]+$/, '')
    const prompts = [], contexts = {}
    const claude = list.filter((c) => c.agent === 'claude' && c.callId && rootOf(c))
    // Prompts that led to no tool call: a turn of their own, placed by time among the others.
    const turns = []
    for (const r of new Set(claude.map(rootOf))) {
      const sessions = await scanPrompts(r, Math.min(...claude.filter((c) => rootOf(c) === r).map((c) => c.t)) - 60000)
      list = list.map((c) => {
        if (c.agent !== 'claude' || !c.callId || rootOf(c) !== r) return c
        const id = c.callId.split('#')[0], session = sessions.find((x) => x.byCall.has(id))
        if (!session) return c
        const p = promptIndex(prompts, id, session.byCall.get(id))
        if (session.context) contexts[session.id] = session.context
        return { ...c, p, s: session.id }
      })
      const termOf = new Map(list.filter((c) => c.s && c.term).map((c) => [c.s, c.term]))
      for (const session of sessions) {
        const term = termOf.get(session.id)
        if (!term) continue
        session.turns.forEach((turn, i) => {
          if (turn.ids.length || turn.t < cutoff) return
          const key = `${session.id}:${i}`
          turns.push({ term, s: session.id, t: turn.t, key, p: promptIndex(prompts, key, turn.text) })
        })
      }
    }
    // The same from Copilot CLI's session files; its sessions are known from the status events.
    const subs = []
    const copilot = list.filter((c) => c.agent === 'copilot' && c.callId && c.term)
    if (copilot.length) {
      const ids = new Set(copilot.flatMap((c) => [...(sessionsOf.get(c.term) ?? [])]))
      const sessions = await scanCopilot(ids, Math.min(...copilot.map((c) => c.t)) - 60000)
      list = list.map((c) => {
        if (c.agent !== 'copilot' || !c.callId) return c
        const id = c.callId.split('#')[0], session = sessions.find((x) => x.byCall.has(id))
        if (!session) return c
        const p = promptIndex(prompts, id, session.byCall.get(id))
        if (session.context) contexts[session.id] = session.context
        return { ...c, p, s: session.id, ...(session.ended && c.run ? { run: false, unfinished: true } : {}) }
      })
      for (const s of sessions) subs.push(...s.subs)
    }
    // The status line knows the window size too, the session file only the tokens.
    for (const id of Object.keys(contexts)) contexts[id] = { ...contexts[id], ...(await statuslineContext(id)) }
    // Attach subagents: only for workspaces where an Agent/Task call was recorded.
    const roots = new Set()
    for (const c of list) if (c.agent === 'claude' && c.ws && /^(agent|task)$/i.test(c.tool)) roots.add((c.ws.split('::')[1] ?? '').replace(/[\\/]+$/, ''))
    for (const r of roots) if (r) subs.push(...(await scanSubagents(r)))
    // The project folder holds the subagents of every earlier session too: keep those that belong to a shown call.
    const seen = new Set(list.map((c) => c.callId?.split('#')[0]))
    const shownSubs = subs.filter((s) => seen.has(s.parentCallId) || s.ids.some((id) => seen.has(id)))
    const owner = new Map()
    for (const s of shownSubs) for (const id of s.ids) owner.set(id, s.agentId)
    if (owner.size) list = list.map((c) => (c.callId && owner.has(c.callId.split('#')[0]) ? { ...c, sub: owner.get(c.callId.split('#')[0]) } : c))
    const open = await openAgents(view, workspaceId)
    // Claude Code's status line knows model and context of a terminal before the first tool call.
    const noted = await statuslineByTerminal()
    const live = {}
    for (const a of [...(open ?? []), ...list.map((c) => ({ terminalId: c.term, agent: c.agent }))]) {
      if (a.agent === 'claude' && noted.has(a.terminalId)) live[a.terminalId] = noted.get(a.terminalId)
    }
    // Commands and outputs can be long: the graph only says which cards have them.
    list = list.map(({ full, out, ...c }) => (full ? { ...c, shell: true } : c))
    // An agent that has answered and only has a shell left is done. A call or a subagent still at work keeps it busy.
    const busy = new Set(list.filter((c) => c.run).map((c) => c.term))
    for (const s of shownSubs) if (!s.finished) busy.add(list.find((c) => c.callId?.split('#')[0] === s.parentCallId)?.term)
    const known = [...agents.values()].filter((a) => inView(a.workspaceId, view)).map(({ answered, ...a }) => (answered && !busy.has(a.terminalId) ? { ...a, state: 'done' } : a))
    return { at: Date.now(), workspace, open, live, prompts, contexts, turns, outcomes: Object.fromEntries(outcomes), calls: list, agents: known, view: view.id, subs: shownSubs.map(({ ids, ...rest }) => ({ ...rest, calls: ids.length })) }
  })

  // A changed file beside its earlier text, in an editor tab of its own.
  const diffs = new Map() // id -> what diff.read answers
  const cleared = new Set() // workspaces whose old placeholder files are gone
  orca.panels.handle('file.diff', async (input) => {
    const { path } = asObject(input)
    if (typeof path !== 'string' || !path) return { opened: false, error: 'No file given' }
    const file = norm(path)
    await settle()
    const call = resolvePaths(calls).reverse().find((c) => c.ws && c.files.includes(file))
    const ws = call && (await callId(call.ws)), root = rootOfWs(ws)
    if (!root) return { opened: false, error: 'No workspace known for this file' }
    try {
      const found = isAbsolute(file) ? null : await locate(root, file)
      const full = fullPath(found?.file ?? file, root), inside = full.toLowerCase().startsWith(root.toLowerCase() + '/')
      const kept = keptBefore(full), now = await textOf(full)
      if (kept === undefined && !inside) return { opened: false, error: 'The earlier text of this file was not seen' }
      const old = kept !== undefined ? kept : await committed(root, full.slice(root.length + 1))
      // Other line endings alone are no change worth showing.
      const plain = (t) => t?.replace(/\r\n/g, '\n') ?? null
      if (plain(old) === plain(now)) return { opened: false, error: 'No difference' }
      const id = createHash('sha1').update(ws + '\n' + full).digest('hex').slice(0, 10), name = full.split('/').pop()
      diffs.set(id, {
        path: full, name, old: old ?? '', new: now ?? '', openable: inside && now !== null,
        source: kept !== undefined ? 'changed by the agent' : 'compared with the last commit',
        oldLabel: kept !== undefined ? 'Before the agent' : 'Last commit', newLabel: now === null ? 'Deleted' : 'Now'
      })
      if (!cleared.has(root)) { cleared.add(root); await rm(join(root, DIFF_DIR), { recursive: true, force: true }) }
      await ignoreTabFile(root)
      await mkdir(join(root, DIFF_DIR, id), { recursive: true })
      // A new time in the file makes a tab that is already open load again.
      await writeFile(join(root, DIFF_DIR, id, name + '.agentdiff'), JSON.stringify({ id, at: Date.now() }))
      await orca.host.call('editor.open', { workspaceId: orcaId(ws), path: `${DIFF_DIR}/${id}/${name}.agentdiff` })
      return { opened: true }
    } catch (e) {
      return { opened: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  orca.panels.handle('diff.read', async (input) => {
    const found = diffs.get(asObject(input).id)
    return found ? { found: true, ...found } : { found: false }
  })

  // The whole command of a card and what it printed.
  orca.panels.handle('call.output', async (input) => {
    const { id } = asObject(input)
    const call = calls.findLast((c) => c.full && String(c.callId ?? c.t) === id)
    return call ? { found: true, command: call.full, output: call.out, running: !!call.run } : { found: false }
  })

  // The Compact and Clear buttons type the slash command into the agent's terminal. Only these two, and only
  // while the agent is done: its Enter must never answer a question or a permission prompt.
  orca.panels.handle('agent.command', async (input) => {
    const { terminalId, command } = asObject(input)
    if (command !== 'compact' && command !== 'clear') return { sent: false, error: 'Unknown command' }
    if (!calls.some((c) => c.term === terminalId && (c.agent === 'claude' || c.agent === 'copilot'))) return { sent: false, error: 'Not a Claude Code or Copilot agent' }
    const send = () => {
      if (stateOf.get(terminalId) !== 'done') throw new Error('The agent is busy')
      return orca.host.call('terminal.sendText', { terminalId, text: '/' + command, enter: true })
    }
    try {
      let r
      try {
        r = await send()
      } catch (e) {
        // Orca only types into terminals of the selected worktree: bring this one to the front, then try again.
        // Orca saves the selection with a delay, hence several tries.
        if (!/active worktree/.test(e?.message)) throw e
        await orca.host.call('terminal.focus', { terminalId })
        for (let i = 0; !r; i++) {
          await new Promise((done) => setTimeout(done, 500))
          try { r = await send() } catch (again) { if (i >= 9 || !/active worktree/.test(again?.message)) throw again }
        }
      }
      return r?.accepted ? { sent: true } : { sent: false, error: 'The terminal did not accept the command' }
    } catch (e) {
      orca.log(`terminal.sendText failed: ${e instanceof Error ? e.message : e}`)
      return { sent: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Clicking an agent that needs an answer brings its terminal tab to the front.
  orca.panels.handle('terminal.focus', async (input) => {
    const { terminalId } = asObject(input)
    if (typeof terminalId !== 'string' || !/^term_[A-Za-z0-9-]+$/.test(terminalId)) return { focused: false }
    try {
      return await orca.host.call('terminal.focus', { terminalId })
    } catch (e) {
      orca.log(`terminal.focus failed: ${e instanceof Error ? e.message : e}`)
      return { focused: false }
    }
  })

  // Opens a touched file in an editor tab. The workspace comes from the call that touched it, and
  // editor.open wants a path relative to that workspace (its root is the middle part of the workspace id).
  orca.panels.handle('file.open', async (input) => {
    const { path } = asObject(input)
    if (typeof path !== 'string' || !path) return { opened: false, error: 'No file given' }
    const full = norm(path)
    await settle()
    const call = resolvePaths(calls).reverse().find((c) => c.ws && c.files.includes(full))
    if (!call) return { opened: false, error: 'No workspace known for this file' }
    let root = norm(call.ws.split('::')[1] ?? '')
    while (root.endsWith('/')) root = root.slice(0, -1)
    let inside
    if (!isAbsolute(full)) {
      // A name from a shell command whose folder is not known: it may be the workspace's own.
      if (full.startsWith('~') || full.split('/').includes('..')) return { opened: false, error: 'File is outside the workspace' }
      if (!root) return { opened: false, error: 'No workspace known for this file' }
      const found = await locate(root, full)
      if (found.error) return { opened: false, error: found.error }
      inside = found.file
    } else {
      if (!root || full.toLowerCase().indexOf(root.toLowerCase() + '/') !== 0) return { opened: false, error: 'File is outside the workspace' }
      inside = full.slice(root.length + 1)
    }
    try {
      await orca.host.call('editor.open', { workspaceId: orcaId(call.ws), path: inside })
      return { opened: true }
    } catch (e) {
      return { opened: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // A file outside the workspace is shown in the system's file manager. Only files the graph knows.
  orca.panels.handle('file.reveal', async (input) => {
    const { path } = asObject(input)
    if (typeof path !== 'string' || !path) return { opened: false, error: 'No file given' }
    const file = norm(path)
    await settle()
    const call = resolvePaths(calls).reverse().find((c) => c.files.includes(file))
    if (!call) return { opened: false, error: 'Not a file of the graph' }
    const full = /^~(\/|$)/.test(file) ? norm(homedir()) + file.slice(1) : fullPath(file, rootOfWs(call.ws && (await callId(call.ws))))
    if (!full) return { opened: false, error: 'The folder of this file is not known' }
    return reveal(resolvePath(full))
  })

  // The tab is a custom editor, so it needs a file in the workspace to open.
  const openTab = async (workspaceId) => {
    const id = await workspaceOf({ workspaceId })
    const root = String(id || '').split('::')[1]?.replace(/[\\/]+$/, '')
    if (!root || !isAbsolute(root)) return { opened: false, error: 'No workspace is open' }
    try {
      await stat(root) // fails for workspaces on a remote host
      await ignoreTabFile(root) // ignored before the file exists, so it never shows as a change
      await writeFile(join(root, TAB_FILE), '', { flag: 'wx' }).catch((e) => { if (e.code !== 'EEXIST') throw e })
      await orca.host.call('editor.open', { workspaceId: orcaId(id), path: TAB_FILE })
      return { opened: true }
    } catch (e) {
      orca.log(`open tab failed: ${e instanceof Error ? e.message : e}`)
      return { opened: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  // The side panel and the tab are the same page; only Orca's caller context says which one is asking.
  orca.panels.handle('view.surface', async (_input, context) => ({ tab: context.panel.surface === 'editor' }))

  orca.commands.register('agentFileGraph.openTab', () => openTab())
  orca.panels.handle('tab.open', async (input) => openTab(asObject(input).workspaceId ?? undefined))

  // null: could not be determined, the panel then says nothing.
  let hooks = { at: 0, enabled: null }
  orca.panels.handle('hooks.status', async () => {
    if (Date.now() - hooks.at > 5000) {
      try {
        const { enabled } = await orcaHooks('status')
        hooks = { at: Date.now(), enabled: typeof enabled === 'boolean' ? enabled : null }
      } catch (e) {
        hooks = { at: Date.now(), enabled: null }
        orca.log(`hook status failed: ${e instanceof Error ? e.message : e}`)
      }
    }
    return { enabled: hooks.enabled }
  })
  // Only ever run by the button in the panel: it changes the agents' own config files.
  orca.panels.handle('hooks.enable', async () => {
    try {
      await orcaHooks('on')
      const { enabled } = await orcaHooks('status')
      hooks = { at: Date.now(), enabled: enabled === true }
      return { enabled: hooks.enabled }
    } catch (e) {
      orca.log(`enabling hooks failed: ${e instanceof Error ? e.message : e}`)
      return { enabled: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // The status line that reports the context window. Changed only by the buttons in the graph.
  let declined = (await orca.storage.get('statuslineDeclined')) === true
  refreshStatusline().catch((e) => orca.log(`status line refresh failed: ${e.message}`))
  const statusline = async (error) => ({ state: await statuslineState(), declined, ...(error ? { error } : {}) })
  orca.panels.handle('statusline.state', () => statusline())
  orca.panels.handle('statusline.decline', async () => {
    declined = true
    await orca.storage.set('statuslineDeclined', true)
    return statusline()
  })
  for (const [name, run] of [['statusline.install', installStatusline], ['statusline.remove', removeStatusline]]) {
    orca.panels.handle(name, async () => {
      try {
        await run()
        return statusline()
      } catch (e) {
        orca.log(`${name} failed: ${e instanceof Error ? e.message : e}`)
        return statusline(e instanceof Error ? e.message : String(e))
      }
    })
  }

  orca.panels.handle('settings.notify', async (input) => {
    // Shared by the side panel and the tab. Without "enabled" this only reads.
    const { enabled } = asObject(input)
    if (typeof enabled === 'boolean') {
      notify = enabled
      await orca.storage.set('notify', notify)
    }
    return { enabled: notify }
  })

  orca.panels.handle('graph.clear', async (input) => {
    const asked = asObject(input)
    const view = await viewOf({ ...asked, workspaceId: await workspaceOf(asked) })
    calls = calls.filter((c) => !inView(c.ws, view))
    forgetAll() // a comparison from now on starts from what the agent finds now
    changed()
    return { ok: true }
  })

  changed()
}
