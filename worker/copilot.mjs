// GitHub Copilot CLI keeps every session as <home>/session-state/<session id>/events.jsonl. Orca's hook reports the tool
// calls, this file adds what the hook does not carry: the prompts, the context window and the subagents.

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_PROMPT = 200000 // the graph gets a shorter piece, the turn dialog the whole

export const copilotHome = () => process.env.COPILOT_HOME || join(homedir(), '.copilot')

/**
 * Prompts by tool call, the context after the last answer and the subagents of one Copilot session file.
 * The first "user.message" of a session carries only injected memories (empty content); real prompts have text.
 * Events of a subagent carry its id at the top level, a subagent's own usage is not the main agent's context.
 */
export function parseSession(text) {
  const byCall = new Map()
  const subs = new Map()
  let prompt = null, context = null, ended = false
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    const d = e.data ?? {}
    // A closed terminal ends the session in the middle of a call; a resumed session writes on after its shutdown.
    if (e.type === 'session.shutdown') ended = true
    else if (e.type === 'user.message' || e.type === 'tool.execution_start') ended = false
    if (e.type === 'user.message') {
      if (e.agentId) continue // the task a subagent was given
      const t = typeof d.content === 'string' ? d.content.trim() : ''
      if (t) prompt = t.slice(0, MAX_PROMPT)
    } else if (e.type === 'tool.execution_start') {
      if (d.toolCallId && prompt) byCall.set(d.toolCallId, prompt)
      const s = e.agentId && subs.get(e.agentId)
      if (s && d.toolCallId) { s.ids.push(d.toolCallId); s.updated = Date.parse(e.timestamp) || s.updated }
    } else if (e.type === 'subagent.started' && e.agentId) {
      subs.set(e.agentId, { agentId: e.agentId, parentCallId: d.toolCallId ?? null, description: d.agentDescription ?? d.agentDisplayName ?? '', type: d.agentType ?? d.agentName ?? '', finished: false, ids: [], updated: Date.parse(e.timestamp) || 0 })
    } else if ((e.type === 'subagent.completed' || e.type === 'subagent.failed') && subs.has(e.agentId)) {
      subs.get(e.agentId).finished = true
    } else if (e.type === 'session.usage_record' && !e.agentId) {
      const u = d.usage ?? {}
      if (u.inputTokens) {
        context = { tokens: u.inputTokens, model: u.model ?? '' }
        if (u.maxPromptTokens) Object.assign(context, { size: u.maxPromptTokens, pct: (u.inputTokens / u.maxPromptTokens) * 100 })
      }
    }
  }
  return { byCall, context, subs: [...subs.values()], ended }
}

const cache = new Map() // session file -> { sig, parsed }
/** The parsed session files of these sessions; files last written before "since" cannot hold calls that are shown. */
export async function scanCopilot(sessionIds, since, home = copilotHome()) {
  const found = []
  for (const id of sessionIds) {
    if (!/^[A-Za-z0-9-]+$/.test(id)) continue
    try {
      const file = join(home, 'session-state', id, 'events.jsonl'), st = await stat(file)
      if (st.mtimeMs < since) continue
      const sig = st.mtimeMs + ':' + st.size
      let c = cache.get(file)
      if (!c || c.sig !== sig) {
        c = { sig, parsed: parseSession(await readFile(file, 'utf8')) }
        cache.set(file, c)
      }
      found.push({ id, ...c.parsed })
    } catch {}
  }
  return found
}
