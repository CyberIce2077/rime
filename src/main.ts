#!/usr/bin/env node
// Rime 0.0.1: a plain REPL over the demo backend. Shows what each call would send
// (system + state + last turns, capped tool output) next to the full history.
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { styleText } from 'node:util'
import { assemble, cap, fullHistory, tokens, type Turn } from './context.ts'
import { demoReply } from './demo.ts'

const STATE = '.rime/state.md'
const HELP = `Type anything. Try "run the tests", "read the config", "remember we use SQLite".
/prompt  show exactly what the next call would send
/state   show the state file
/exit    quit (or Ctrl-D)`

let state = existsSync(STATE) ? readFileSync(STATE, 'utf8') : ''
const turns: Turn[] = []
const dim = (s: string) => styleText('dim', s)
const k = (s: string) => (tokens(s) < 1000 ? `${tokens(s)}` : `${(tokens(s) / 1000).toFixed(1)}k`)
const count = (s: string) => s.split('\n').length

function meter() {
  const { prompt, parts, kept } = assemble(state, turns)
  return dim(`sends ${k(prompt)} tokens: system ${k(parts.system)} · state ${k(parts.state)} · last ${kept} of ${turns.length} turns ${k(parts.turns)}  |  full history ${k(fullHistory(turns))}`)
}

console.log(`rime 0.0.1 · demo backend, no model connected · /help`)
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '› ' })
let closed = false // Ctrl-D or end of piped input can close readline mid-reply
rl.on('close', () => (closed = true))
rl.prompt()

for await (const raw of rl) {
  const line = raw.trim()
  if (line === '/exit') break
  else if (line === '/help') console.log(HELP)
  else if (line === '/state') console.log(state || dim('(empty)'))
  else if (line === '/prompt') console.log(assemble(state, turns).prompt)
  else if (line) {
    const r = demoReply(line, state)
    for (const t of r.tools) {
      console.log(dim(`⏺ ${t.name} ${t.input} → ${count(t.output)} lines, model sees ${count(cap(t.output))}`))
    }
    if (r.state !== undefined) {
      state = r.state
      mkdirSync('.rime', { recursive: true })
      writeFileSync(STATE, state)
    }
    for (const word of r.reply.split(/(?<= )/)) {
      process.stdout.write(word)
      await sleep(15)
    }
    process.stdout.write('\n')
    turns.push({ user: line, tools: r.tools, reply: r.reply })
    console.log(meter())
  }
  if (!closed) rl.prompt()
}
rl.close()
