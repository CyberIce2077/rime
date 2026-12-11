#!/usr/bin/env node
// Rime 0.0.2: the demo backend behind a Claude-style terminal UI (input pinned at the bottom, "/" command menu).
// Shows what each call would send (system + state + last turns, capped tool output) next to the full history.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { styleText } from 'node:util'
import { assemble, cap, fullHistory, tokens, type Turn } from './context.ts'
import { demoReply } from './demo.ts'
import { startUI, type Command } from './ui.ts'

const STATE = '.rime/state.md'
let state = existsSync(STATE) ? readFileSync(STATE, 'utf8') : ''
const turns: Turn[] = []
const dim = (s: string) => styleText('dim', s)
const k = (s: string) => (tokens(s) < 1000 ? `${tokens(s)}` : `${(tokens(s) / 1000).toFixed(1)}k`)
const count = (s: string) => s.split('\n').length

const commands: Command[] = [
  { name: '/help', desc: 'What to try', run: () => ui.write('Type anything. Try "run the tests", "read the config", "remember we use SQLite".\nType / for commands.\n\n') },
  { name: '/prompt', desc: 'Show exactly what the next call would send', run: () => ui.write(assemble(state, turns).prompt + '\n\n') },
  { name: '/state', desc: 'Show the state file', run: () => ui.write((state || dim('(empty)\n')) + '\n') },
  { name: '/exit', desc: 'Quit (or Ctrl-D)', run: () => ui.close() },
]

function meter() {
  const { prompt, parts, kept } = assemble(state, turns)
  return dim(`sends ${k(prompt)} tokens: system ${k(parts.system)} · state ${k(parts.state)} · last ${kept} of ${turns.length} turns ${k(parts.turns)}  |  full history ${k(fullHistory(turns))}`)
}

async function handle(line: string) {
  if (line.startsWith('/')) {
    const c = commands.find(c => c.name === line.split(' ')[0])
    return c ? c.run() : ui.write(`Unknown command ${line}. Type / to see the commands.\n\n`)
  }
  const r = demoReply(line, state)
  for (const t of r.tools) ui.write(dim(`⏺ ${t.name} ${t.input} → ${count(t.output)} lines, model sees ${count(cap(t.output))}`) + '\n')
  if (r.state !== undefined) {
    state = r.state
    mkdirSync('.rime', { recursive: true })
    writeFileSync(STATE, state)
  }
  for (const word of r.reply.split(/(?<= )/)) {
    ui.write(word)
    await sleep(15)
  }
  turns.push({ user: line, tools: r.tools, reply: r.reply })
  ui.write(`\n${meter()}\n\n`)
}

const ui = startUI(commands, handle)
ui.write(`rime 0.0.2 · demo backend, no model connected\n\n`)
