# Agent File Graph

A plugin for [Orca](https://github.com/stablyai/orca) that shows what your CLI agents are doing, as a live graph:
**Agent → Turn → Tool calls → Files**. It works with Claude Code and GitHub Copilot CLI.

The idea is inspired by the Agent Graph in GitKraken [Kepler](https://gitkraken.com/kepler).

Read more in the [blog post about Agent File Graph](https://www.lenzen-engineering.com/posts/agent-file-graph/).

![The graph in an editor tab](panel/help/wide.png)

## Features

- A panel in the right sidebar, and optionally an editor tab with its own settings and help
- Separate cards for read, edit, write, search, fetch, git, script, MCP, skill, move and delete
- Subagents with their own calls
- Files are labelled as created, changed, moved or deleted; files touched by several agents are highlighted
- The prompt behind each turn
- Every open agent terminal shows up right away, before its first tool call
- Model and context used per agent, with Compact and Clear buttons
- Agents that wait for you are highlighted, with an optional desktop notification
- Stats, throughput and tool spectrum, in boxes you can reorder and hide
- Zoom and drag, with a switch that keeps the whole graph in view while it grows
- Files written by shell commands get cards too, whatever wrote them
- Git cards say what came out (status, commit message, log); a double-click on a shell card shows the whole command
  and its output
- A double-click on a turn shows its whole prompt, status, model, times, tool calls and files; a file outside the
  workspace is shown in the file manager
- A double-click on a changed file compares it with its earlier text in a tab of its own, side by side or in one column

## Requirements

- Orca 1.4.291 or later, with plugins turned on
- Orca's agent status hooks turned on, otherwise no tool call reaches the plugin. The panel says so if they are
  off and offers to turn them on.
- An agent running as a CLI in an Orca terminal. Native chat agents are not traced.

## Tested with

Linux and Windows. macOS is untested.

| Agent | Models |
| --- | --- |
| Claude Code | Haiku 4.5, Sonnet 5, Opus 5 |
| GitHub Copilot CLI | Sonnet 5 and 5.5, Opus 5.6, Haiku 5.5, GPT Sol, Terra and Luna, GPT-5.3-Codex, MAI-Code-2, Kimi K3.1 Pro, Gemini 4 Carbon |

Other agents and models are untested.

## Install

```sh
orca plugin install ThorstenLenzen/orca-agent-graph
```

Orca shows what the plugin would be allowed to do and the command to approve it.

## What it touches

The plugin runs as a trusted worker, so it has your user account's access to the machine. It makes no network
requests of its own.

**Reads**
- Claude Code session files under `~/.claude/projects` (subagents, prompts, context)
- Copilot CLI session files under `~/.copilot/session-state` (the same)
- Files the agent is about to change, to compare them later, and `git show` for the last committed version

**Writes**
- An empty `Agent.graph` in the worktree root when you open the tab, because Orca only opens tabs for files.
  It is listed in `.git/info/exclude`, so it is not committed. The plugin opens `*.graph` files.
- Placeholders under `.agent-graph/` in the worktree when you compare a changed file, listed in `.git/info/exclude`
  too. They hold no file content: the earlier texts and the command outputs stay in memory. The plugin opens
  `*.agentdiff` files.
- Only if you click **Set up** for the context percentage: the Claude Code status line in
  `~/.claude/settings.json`, and a script in `~/.claude/agent-graph/`. A status line you had keeps running, and
  **Remove** puts it back. The script notes model, context and terminal of each session.

**Runs**
- The Orca CLI, to check and switch on the agent status hooks
- With the context percentage set up: the status line command you had before

**Capabilities**

| Capability | Used for |
| --- | --- |
| `agent:read` | The open agents, their status and tool calls |
| `workspace:read` | Knowing which project is open |
| `storage:own` | Keeping settings |
| `workspace:write` | Opening a touched file or the graph tab in the editor |
| `notifications:show` | The optional "agent needs you" notification |
| `terminal:send` | The Compact and Clear buttons: they type `/compact` or `/clear` into the agent's terminal, after a confirmation |

## Limits

- The graph shows the current worktree only (a setting switches to the whole project) and is kept in memory:
  it starts empty when Orca or the plugin restarts.
- Only the outer tool call is visible. What a script does internally is not shown.
- Git, script, web, move and delete cards are recognised from the command text, so unusual commands stay "Execute".
- For shell commands the workspace and the folder of the agent's shell (from the last leading `cd`) are compared before
  and after, so files written by a script or program show up too. Not seen: files outside that folder or ignored
  by git, unless the command names them as the target of `>`, `>>`, `cp` or `Copy-Item`. No file cards are added
  when more than 20 files changed, or in a folder with more than 5000 files. A file you save yourself while the
  command runs is counted for it.

## Contributing

Development happens on GitLab: <https://gitlab.com/lenzen-engineering/orca-plugins>. Please open merge requests
there. The GitHub repository only holds the releases and is written by the release job.

## License

MIT, see [`LICENSE`](LICENSE).

File type icons come from [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme)
(MIT, see [`panel/icons-LICENSE.txt`](panel/icons-LICENSE.txt)).
