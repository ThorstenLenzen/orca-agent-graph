// What a shell command printed, and the short line a git card shows about it.

const MAX = 20000

/** Copilot CLI's text for the model: older builds say text_result_for_llm, current ones textResultForLlm. */
export const llmText = (out) => out?.textResultForLlm ?? out?.text_result_for_llm

/** The text of a tool's answer: Claude Code gives { stdout, stderr } or the error as text, Copilot CLI { textResultForLlm }. */
export const outputText = (out) => (typeof out === 'string' ? out : String(llmText(out) ?? [out?.stdout, out?.stderr].filter(Boolean).join('\n')))

/** Keeps the start and the end of a very long text. */
export const clip = (text) => (text.length <= MAX ? text : `${text.slice(0, MAX * 0.4)}\n… ${text.length - MAX} characters left out …\n${text.slice(-MAX * 0.6)}`)

const baseName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

function status(args, output) {
  const short = /(^|\s)(-[a-z]*s[a-z]*|--short|--porcelain\S*)(\s|$)/.test(args)
  const branch = (/^On branch (\S+)/m.exec(output) ?? /^## (?:No commits yet on )?(\S+?)(?:\.\.\.|\s|$)/m.exec(output))?.[1]
  const ahead = (/ahead of '[^']+' by (\d+)/.exec(output) ?? /^## .*\[ahead (\d+)/m.exec(output))?.[1]
  const behind = (/behind '[^']+' by (\d+)/.exec(output) ?? /^## .*behind (\d+)\]/m.exec(output))?.[1]
  const changed = new Set(), fresh = new Set(), gone = new Set()
  if (short) {
    for (const m of output.matchAll(/^([ MADRCU?!]{2}) (\S.*)$/gm)) (/[?A]/.test(m[1]) ? fresh : m[1].includes('D') ? gone : changed).add(m[2])
  } else {
    for (const m of output.matchAll(/^\t(modified|renamed|copied|both modified|new file|deleted):\s+(.+)$/gm)) (m[1] === 'new file' ? fresh : m[1] === 'deleted' ? gone : changed).add(m[2])
    const untracked = /^Untracked files:\n(?: {2}\(.*\n)*((?:\t.*\n?)+)/m.exec(output)?.[1]
    for (const line of untracked?.split('\n') ?? []) if (line.trim()) fresh.add(line.trim())
  }
  const counts = [[changed, 'changed'], [fresh, 'new'], [gone, 'deleted']].filter(([s]) => s.size).map(([s, what]) => `${s.size} ${what}`)
  if (!counts.length && (/working tree clean|nothing to commit/.test(output) || (short && branch))) counts.push('clean')
  const where = [branch, ahead && '↑' + ahead, behind && '↓' + behind].filter(Boolean).join(' ')
  return [where, ...counts].filter(Boolean).join(' · ')
}

function commit(args, command, output) {
  const flags = ['--amend', '--no-verify', '--allow-empty', '--fixup', '--signoff'].filter((f) => args.includes(f))
  if (/(^|\s)-[a-z]*a[a-z]*(\s|$)/.test(args)) flags.unshift('-a')
  // What git answers is exact; a quiet commit leaves the message of the command: a here-document or -m.
  const subject = /^\[[^\]\n]* [0-9a-f]{7,}\] (.+)$/m.exec(output)?.[1]
    ?? /<<-?[ \t]*['"]?(\w+)['"]?[^\n]*\n\s*([^\n]+)/.exec(command)?.[2]
    ?? /\s-[a-z]*m\s*(?:"([^"\n]*)|'([^'\n]*))/.exec(command)?.slice(1).find((x) => x !== undefined)
  return [...flags, subject?.trim()].filter(Boolean).join(' · ')
}

function log(output) {
  const one = /^[*|\\/ ]*([0-9a-f]{7,40}) (?:\([^)]*\) )?(.+)$/m.exec(output)
  if (one) return `${one[1].slice(0, 7)} ${one[2]}`
  const hash = /^commit ([0-9a-f]{40})/m.exec(output)?.[1]
  return hash ? `${hash.slice(0, 7)} ${/^ {4}(\S.*)$/m.exec(output)?.[1] ?? ''}`.trim() : ''
}

/**
 * The second line of a git card. segment: the git command itself ("git status -sb"), command: the whole shell
 * command around it, output: what all of it printed, so only lines that can be told apart are used.
 */
export function gitSummary({ sub, segment, command, output, files, failed }) {
  const at = segment.indexOf(sub, segment.search(/\bgit\b/) + 3)
  const args = (sub && at >= 0 ? segment.slice(at + sub.length) : '').replace(/<<[\s\S]*$/, '').replace(/\s*\d?>&?\s*\S+/g, '').trim()
  const error = failed && /^(?:fatal|error): .+$/m.exec(output)?.[0]
  if (error) return error
  if (sub === 'status') return status(args, output) || args
  if (sub === 'commit') return commit(args, command, output) || args
  if (sub === 'add') return [...args.split(/\s+/).filter((a) => a.startsWith('-') && a !== '--'), files.map(baseName).join(', ')].filter(Boolean).join(' ') || args
  if (sub === 'log') return log(output) || args
  if (sub === 'push') return /^\s*(\S.* -> \S+.*)$/m.exec(output)?.[1].trim() ?? args
  return args
}
