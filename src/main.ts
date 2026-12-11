#!/usr/bin/env node
// Rime: the demo backend behind a Claude-style terminal UI, with sessions in SQLite and hybrid
// search (keywords + embeddings) over them. Shows what each call would send (system + project memory +
// task state + last turns, capped tool output) next to the full history.
// Usage: rime                  start a new session
//        rime --resume [id]    resume a session (pick one if no id)
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { styleText } from 'node:util'
import { assemble, cap, fullHistory, tokens, type ToolCall, type Turn } from './context.ts'
import { demoReply, type Reply } from './demo.ts'
import { download, embed, hasModel, MODEL, watch, type EmbedderState } from './embed.ts'
import { pickSession } from './picker.ts'
import { hitLine, openStore } from './store.ts'
import { bar, echo, eye, onRed, orange, startUI, type Command } from './ui.ts'

// A project is the folder Rime starts in, like Claude Code. Everything (sessions, project memory, task
// state) lives in one database, ~/.rime/rime.db, so search works across sessions and projects and nothing
// lands inside the project's repo.
const VERSION = '0.0.9'
const project = process.cwd()
const store = openStore(join(homedir(), '.rime', 'rime.db'))

const dim = (s: string) => styleText('dim', s)
const count = (s: string) => s.split('\n').length
const toolLine = (t: ToolCall) => dim(`⏺ ${t.name} ${t.input} → ${count(t.output)} lines, model sees ${count(cap(t.output))}`) + '\n'
const transcript = (ts: Turn[]) => ts.map(t => echo(t.user) + t.tools.map(toolLine).join('') + `${t.reply}\n\n`).join('')

let branch: string | undefined // the git branch, shown and filtered by in the resume picker
try {
  branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

// `rime --resume` without an id opens the session picker, like Claude Code (piped input: the most recent).
const args = process.argv.slice(2)
let resumeId = args[1]
if (args[0] === '--resume' && !resumeId && process.stdin.isTTY && process.stdout.isTTY) {
  const picked = await pickSession({
    project,
    branch,
    list: p => store.sessions(p),
    rename: store.rename,
    preview: r => transcript(store.load(r.project, r.id)?.turns ?? []),
  })
  if (!picked) process.exit(0)
  if (picked.project !== project) {
    // Tools run in the folder Rime starts in, so a session continues in its own folder.
    const dir = /^[\w./~-]+$/.test(picked.project) ? picked.project : `'${picked.project.replaceAll("'", `'\\''`)}'`
    process.stdout.write('\x1b[?1049l\x1b[?25h')
    console.log(`This session is from another folder. Resume it with:\ncd ${dir} && rime --resume ${picked.id}`)
    process.exit(0)
  }
  resumeId = picked.id
}
const resumed = args[0] === '--resume' ? store.load(project, resumeId) : undefined
if (args[0] === '--resume' && !resumed) {
  console.error(resumeId ? `No session ${resumeId} for ${project}` : `No session to resume for ${project}`)
  process.exit(1)
}
const id = resumed?.id ?? randomUUID()
let vectors = store.vectors && hasModel()
const turns: Turn[] = resumed?.turns ?? []

let memory = store.getState(project, null) // shared by every session of this project
let state = store.getState(project, id) // this session's task state
const k = (s: string) => (tokens(s) < 1000 ? `${tokens(s)}` : `${(tokens(s) / 1000).toFixed(1)}k`)
// Every command is listed in DECISIONS.md ("Commands"); add it there when adding it here.
const commands: Command[] = [{ name: '/exit', desc: 'Exit Rime', run: () => ui.close() }]

function meter() {
  const { prompt, parts, kept } = assemble(memory, state, turns)
  return dim(`sends ${k(prompt)} tokens: system ${k(parts.system)} · memory ${k(parts.memory)} · state ${k(parts.state)} · last ${kept} of ${turns.length} turns ${k(parts.turns)}  |  full history ${k(fullHistory(turns))}`)
}

// Right-aligned above the input: what the next call sends against the full history.
function showContext() {
  if (!turns.length) return
  const sent = assemble(memory, state, turns).prompt
  const full = fullHistory(turns)
  ui.corner(`${dim('CONTEXT')} ${bar(tokens(sent) / tokens(full))} ${dim(`${k(sent)} / ${k(full)}`)}`)
}

// Embed every turn that isn't yet: a new one right after it's saved, then old ones (backfill). Progress
// is in the database, so whatever is left when Rime exits continues next time; the embedder exits with Rime.
let indexing = false
let left = 0 // turns still to embed
async function index() {
  if (!vectors || indexing) return
  indexing = true
  try {
    for (let batch; (batch = store.unembedded(8)).length; ) {
      left = store.unembeddedCount()
      for (const t of batch) {
        showStatus()
        store.saveVectors(t.id, await embed(t.texts), MODEL)
        left--
      }
    }
  } catch {
    // embedder failed: keyword search still works; try again after the next turn
  } finally {
    indexing = false
    left = 0
    showStatus()
  }
}

// Under the input: when the search model downloads, loads, works and stays loaded (it exits after a minute idle).
let model: EmbedderState = 'off'
let downloading = false
const showStatus = () =>
  ui.status(
    downloading ? 'downloading search model…'
    : model === 'loading' ? 'loading search model…'
    : left ? `indexing ${left} turn${left === 1 ? '' : 's'}…`
    : model === 'ready' ? 'search model loaded'
    : '',
  )
watch(s => ((model = s), showStatus()))

// Demo of the coming recall tool: hybrid search over every session of every project, as short hit lines.
async function recall(query: string): Promise<Reply> {
  ui.status('searching…')
  const vector = vectors ? (await embed([query], true).catch(() => []))[0] : undefined
  showStatus()
  const hits = store.search(query, undefined, 10, vector).map(hitLine).join('\n') || '(no matches)'
  return {
    tools: [{ name: 'recall', input: query, output: hits }],
    reply: `${hits}\n\nSearched by ${vector ? 'keywords and meaning' : 'keywords only'}; a model gets these lines (~30 tokens each) and opens the turn it needs.`,
  }
}

async function handle(line: string) {
  if (line.startsWith('/')) {
    const c = commands.find(c => c.name === line.split(' ')[0])
    return c ? c.run() : ui.write(`Unknown command ${line}. Type / to see the commands.\n\n`)
  }
  const query = line.match(/^recall\b:?\s*(.+)/i)?.[1]
  const r = query ? await recall(query) : demoReply(line, memory, state)
  ui.write(r.tools.map(toolLine).join(''))
  if (r.memory !== undefined) store.setState(project, null, (memory = r.memory))
  if (r.state !== undefined) store.setState(project, id, (state = r.state))
  for (const word of r.reply.split(/(?<= )/)) {
    ui.write(word)
    await sleep(15)
  }
  const turn = { user: line, tools: r.tools, reply: r.reply }
  turns.push(turn)
  store.saveTurn(id, project, turn, branch)
  void index()
  ui.write(`\n${meter()}\n\n`)
  showContext()
}

// Like Claude Code: after exiting, say how to come back to this conversation.
const farewell = () => (turns.length ? `\nResume this session with:\nrime --resume ${id}\n` : '')

const ui = startUI(commands, handle, farewell)
// First run (or the model was deleted): fetch it in the background; search is keywords only until it lands.
// Offline or failed: try again next start.
downloading = store.vectors && !vectors
if (downloading) {
  showStatus()
  download()
    .then(() => (vectors = true))
    .catch(() => {})
    .finally(() => ((downloading = false), showStatus(), void index()))
}
// Header in Claude Code's place and shape. Logo: a hazard chip in EVA-02 colours (orange stripes, red
// chip with its green eyes, 霧氷 = "rime ice"). Beside it: name + version, KEY:VALUE telemetry, folder + branch.
// (The download shows in the hint line, so search here is what works right now.)
const home = homedir()
const folder = project === home || project.startsWith(home + '/') ? '~' + project.slice(home.length) : project
const telemetry = (pairs: [string, string][]) => pairs.map(([key, value]) => orange(`${key}:`) + dim(value)).join('  ')
const stripes = orange('╱'.repeat(8))
ui.write(
  [
    ` ${stripes}   ${styleText('bold', 'RIME')} ${dim(`v${VERSION}`)}`,
    ` ${onRed(' ')}${eye('▪')}${onRed('霧氷')}${eye('▪')}${onRed(' ')}   ${telemetry([['BACKEND', 'DEMO'], ['SEARCH', vectors ? 'HYBRID' : 'KEYWORDS'], ['SESSION', id.slice(0, 8)]])}`,
    ` ${stripes}   ${dim(branch ? `${folder} · ${branch}` : folder)}`,
  ].join('\n') + '\n\n',
)
ui.write(transcript(turns))
if (turns.length) ui.write(`${meter()}\n\n`)
showContext()
void index()
