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
import { pickSession, titleCard } from './picker.ts'
import { hitLine, openStore } from './store.ts'
import { alert, bar, blue, echo, eva02, eye, green, onRed, orange, red, startUI, telemetry, type Command } from './ui.ts'

// A project is the folder Rime starts in, like Claude Code. Everything (sessions, project memory, task
// state) lives in one database, ~/.rime/rime.db, so search works across sessions and projects and nothing
// lands inside the project's repo.
const VERSION = '0.0.11'
const project = process.cwd()
const home = homedir()
const folder = project === home || project.startsWith(home + '/') ? '~' + project.slice(home.length) : project // as shown
const store = openStore(join(homedir(), '.rime', 'rime.db'))

const dim = (s: string) => styleText('dim', s)
const count = (s: string) => s.split('\n').length
// A tool call: its name as a label, the input, then the output's lines and what the model sees of them.
const toolLine = (t: ToolCall) => `${dim('⏺')} ${orange(t.name.toUpperCase())} ${dim(t.input)}  ${telemetry([['LINES', count(t.output)], ['MODEL_SEES', count(cap(t.output))]])}\n`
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
    console.log(`This session is from another folder. Resume it with:\n${orange(`cd ${dir} && rime --resume ${picked.id}`)}`)
    process.exit(0)
  }
  resumeId = picked.id
}
// The id can be shortened to any start only one of the project's sessions has (the header shows 8).
// A new session is saved with its first message, so an id shown for a session left empty can't resume.
let resumed: ReturnType<typeof store.load>
if (args[0] === '--resume') {
  const ids = resumeId ? store.matching(project, resumeId) : []
  resumed = resumeId ? (ids.length === 1 ? store.load(project, ids[0]) : undefined) : store.load(project)
  if (!resumed) {
    console.error(
      `${alert(' 警告 ')} ` +
        red(
          ids.length > 1 ? `${resumeId} matches more than one session in ${folder}; type more of the id.`
          : resumeId ? `No session ${resumeId} in ${folder}. A session is saved with its first message.`
          : `No session to resume in ${folder}.`,
        ),
    )
    process.exit(1)
  }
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
  const sends = telemetry([['SENDS', k(prompt)], ['SYSTEM', k(parts.system)], ['MEMORY', k(parts.memory)], ['STATE', k(parts.state)], ['TURNS', `${k(parts.turns)} (LAST ${kept}/${turns.length})`]])
  return `${sends}${dim('  //  ')}${telemetry([['HISTORY', k(fullHistory(turns))]])}`
}

// Right-aligned above the input: what the next call sends against the full history.
// Right-aligned above the input, the sync rate: the share of the history the next call doesn't resend, in
// EVA-02 red (a full bar = Rime doing its job). The exact numbers are in the line under each reply.
function showContext() {
  if (!turns.length) return
  const sync = Math.max(0, 1 - tokens(assemble(memory, state, turns).prompt) / tokens(fullHistory(turns)))
  ui.corner(`${orange('SYNC')} ${bar(sync, 8, eva02)} ${styleText('bold', eva02(`${(sync * 100).toFixed(1)}%`))}`)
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

// Under the input: when the search model downloads, loads and works (blue), then that it loaded (green).
// "loading" shows at least 1 s (a 0.4 s load would just flash), "loaded" for 2 s, like every short
// confirmation (the clipboard's too). Downloading, indexing and searching show exactly as long as they last.
let phase: 'off' | 'loading' | 'loaded' = 'off'
let phaseTimer: NodeJS.Timeout | undefined
let loadingSince = 0
let downloading = false
const showStatus = () =>
  ui.status(
    downloading ? blue('downloading search model…')
    : phase === 'loading' ? blue('loading search model…')
    : left ? blue(`indexing ${left} turn${left === 1 ? '' : 's'}…`)
    : phase === 'loaded' ? green('search model loaded')
    : '',
  )
const after = (ms: number, next: typeof phase, then?: () => void) =>
  (phaseTimer = setTimeout(() => ((phase = next), showStatus(), then?.()), ms))
watch((s: EmbedderState) => {
  clearTimeout(phaseTimer)
  if (s === 'loading') (phase = 'loading'), (loadingSince = Date.now())
  else if (s === 'ready') after(Math.max(0, loadingSince + 1000 - Date.now()), 'loaded', () => after(2000, 'off'))
  else phase = 'off' // exited (a minute idle) or failed
  showStatus()
})

// Demo of the coming recall tool: hybrid search over every session of every project, as short hit lines.
async function recall(query: string): Promise<Reply> {
  ui.status(blue('searching…'))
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
    return c ? c.run() : ui.write(`${alert(' 警告 ')} ${red(`Unknown command ${line}.`)} Type / to see the commands.\n\n`)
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
  if (turns.length === 1) ui.header(header()) // saved: the session id can be resumed now
  void index()
  ui.write(`\n${meter()}\n\n`)
  showContext()
}

// Like Claude Code: after exiting, say how to come back to this conversation.
const farewell = () => (turns.length ? `\n${dim('Resume this session with:')}\n${orange(`rime --resume ${id}`)}\n` : '')

const ui = startUI(commands, handle, farewell)
// First run (or the model was deleted): fetch it in the background; search is keywords only until it lands.
// Offline or failed: try again next start.
downloading = store.vectors && !vectors
if (downloading) {
  showStatus()
  download()
    .then(() => (vectors = true))
    .catch(() => {})
    .finally(() => ((downloading = false), ui.header(header()), showStatus(), void index()))
}
// Header in Claude Code's place and shape. Logo: a hazard chip in EVA-02 colours (orange stripes, red
// chip with its green eyes, 霧氷 = "rime ice"). Beside it: name + version, KEY:VALUE telemetry, folder + branch.
// Redrawn when it changes: SEARCH once the model is downloaded, SESSION from NEW to the id once the first
// message is saved (only then can it be resumed).
const stripes = orange('╱'.repeat(8))
const header = () =>
  [
    ` ${stripes}   ${styleText('bold', 'RIME')} ${dim(`v${VERSION}`)}`,
    ` ${onRed(' ')}${eye('▪')}${onRed('霧氷')}${eye('▪')}${onRed(' ')}   ${telemetry([['BACKEND', 'DEMO'], ['SEARCH', vectors ? 'HYBRID' : 'KEYWORDS'], ['SESSION', turns.length ? id.slice(0, 8) : 'NEW']])}`,
    ` ${stripes}   ${dim(branch ? `${folder} · ${branch}` : folder)}`,
    '',
    // 起動 (boot): what Rime checked on start. The search model is READY once on disk (it loads on first use).
    ` ${orange('起動')} ${dim('BOOT')}   ${dim('DATABASE ···')} ${green('OK')}   ${dim('SEARCH MODEL ···')} ${
      !store.vectors ? dim('OFF') : downloading ? blue('DOWNLOADING') : vectors ? green('READY') : red('MISSING')
    }   ${dim('BACKEND ···')} ${orange('DEMO')}`,
  ].join('\n') + '\n\n'
ui.header(header())

// A resumed session opens with a title card, like an episode's: 第参話 = this folder's 3rd session.
if (resumed) ui.write(`${titleCard(store.sessions(project).find(r => r.id === id)!, (process.stdout.columns || 80) - 1)}\n\n`)
ui.write(transcript(turns))
if (turns.length) ui.write(`${meter()}\n\n`)
showContext()
void index()
