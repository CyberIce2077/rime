#!/usr/bin/env node
// Rime 0.0.4: the demo backend behind a Claude-style terminal UI, with sessions in SQLite.
// Shows what each call would send (system + project memory + task state + last turns, capped tool output)
// next to the full history.
// Usage: rime                  start a new session
//        rime --resume [id]    resume a session (the most recent one if no id)
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { styleText } from 'node:util'
import { assemble, cap, fullHistory, tokens, type ToolCall, type Turn } from './context.ts'
import { demoReply } from './demo.ts'
import { openStore } from './store.ts'
import { echo, startUI, type Command } from './ui.ts'

// A project is the folder Rime starts in, like Claude Code. Everything (sessions, project memory, task
// state) lives in one database, ~/.rime/rime.db, so search works across sessions and projects and nothing
// lands inside the project's repo.
const project = process.cwd()
const store = openStore(join(homedir(), '.rime', 'rime.db'))

const args = process.argv.slice(2)
const resumed = args[0] === '--resume' ? store.load(project, args[1]) : undefined
if (args[0] === '--resume' && !resumed) {
  console.error(args[1] ? `No session ${args[1]} for ${project}` : `No session to resume for ${project}`)
  process.exit(1)
}
const id = resumed?.id ?? randomUUID()
const turns: Turn[] = resumed?.turns ?? []

let memory = store.getState(project, null) // shared by every session of this project
let state = store.getState(project, id) // this session's task state
const dim = (s: string) => styleText('dim', s)
const k = (s: string) => (tokens(s) < 1000 ? `${tokens(s)}` : `${(tokens(s) / 1000).toFixed(1)}k`)
const count = (s: string) => s.split('\n').length

// Every command is listed in DECISIONS.md ("Commands"); add it there when adding it here.
const commands: Command[] = [{ name: '/exit', desc: 'Exit Rime', run: () => ui.close() }]

function meter() {
  const { prompt, parts, kept } = assemble(memory, state, turns)
  return dim(`sends ${k(prompt)} tokens: system ${k(parts.system)} · memory ${k(parts.memory)} · state ${k(parts.state)} · last ${kept} of ${turns.length} turns ${k(parts.turns)}  |  full history ${k(fullHistory(turns))}`)
}

const showTools = (tools: ToolCall[]) => {
  for (const t of tools) ui.write(dim(`⏺ ${t.name} ${t.input} → ${count(t.output)} lines, model sees ${count(cap(t.output))}`) + '\n')
}

async function handle(line: string) {
  if (line.startsWith('/')) {
    const c = commands.find(c => c.name === line.split(' ')[0])
    return c ? c.run() : ui.write(`Unknown command ${line}. Type / to see the commands.\n\n`)
  }
  const r = demoReply(line, memory, state)
  showTools(r.tools)
  if (r.memory !== undefined) store.setState(project, null, (memory = r.memory))
  if (r.state !== undefined) store.setState(project, id, (state = r.state))
  for (const word of r.reply.split(/(?<= )/)) {
    ui.write(word)
    await sleep(15)
  }
  const turn = { user: line, tools: r.tools, reply: r.reply }
  turns.push(turn)
  store.saveTurn(id, project, turn)
  ui.write(`\n${meter()}\n\n`)
}

// Like Claude Code: after exiting, say how to come back to this conversation.
const farewell = () => (turns.length ? `\nResume this session with:\nrime --resume ${id}\n` : '')

const ui = startUI(commands, handle, farewell)
ui.write(`rime 0.0.4 · demo backend, no model connected\n\n`)
for (const t of turns) {
  ui.write(echo(t.user))
  showTools(t.tools)
  ui.write(`${t.reply}\n\n`)
}
if (turns.length) ui.write(`${meter()}\n\n`)
