#!/usr/bin/env node
// Rime: Claude (Agent SDK, the user's own login) behind a Claude-style terminal UI, with sessions in SQLite
// and hybrid search (keywords + embeddings) over them. Each call sends system + project memory + task
// state + last turns with capped tool output, never the full history.
// Usage: rime                  start a new session
//        rime --resume [id]    resume a session (pick one if no id)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { styleText } from 'node:util'
import { claudeTurn, EFFORTS, MODELS, pickRelevant, ROLES, summarize, type Effort, type ModelName, type Role, type Usage } from './claude.ts'
import { assemble, calibrate, cap, historyTokens, KEEP_TURNS, message, OLD_LINES, relatedText, relatedTokens, SUMMARY_TURNS, tokens, type Image, type Step, type ToolCall, type Turn } from './context.ts'
import { download, embed, hasModel, MODEL } from './embed.ts'
import { pickSession, titleCard } from './picker.ts'
import { GATE, hitLine, openStore } from './store.ts'
import { alert, bar, blue, echo, eva02, eye, headline, kanjiFor, onRed, orange, orangeDim, red, renderMarkdown, startUI, stepRow, telemetry, type Command } from './ui.ts'

// A project is the folder Rime starts in, like Claude Code. Everything (sessions, project memory, task
// state) lives in one database, ~/.rime/rime.db, so search works across sessions and projects and nothing
// lands inside the project's repo.
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string // was a constant that stayed 0.0.12 in the 0.0.13 release
const project = process.cwd()
const home = homedir()
const folder = project === home || project.startsWith(home + '/') ? '~' + project.slice(home.length) : project // as shown
const store = openStore(join(homedir(), '.rime', 'rime.db'))

const dim = (s: string) => styleText('dim', s)
const count = (s: string) => s.split('\n').length
// A tool call: its name as a label, the input, then the output's lines and what the model sees of them.
// LINES: the output's lines; for write, the lines of the file it wrote (its output is "wrote N lines").
const lines = (t: ToolCall) => Number((t.name === 'write' && t.output.match(/^wrote (\d+) lines$/)?.[1]) || count(t.output))
// seen: what the model got (later turns see every old output capped like this).
const toolLine = (t: ToolCall, seen = cap(t.output, OLD_LINES, OLD_LINES)) => `${dim('⏺')} ${orange(t.name.toUpperCase())} ${dim(t.input.split('\n')[0])}  ${telemetry([['LINES', lines(t)], ['MODEL_SEES', count(seen)]])}\n`
// Saved steps come back as the rows they were (turns from before steps were saved show their tool lines).
// Claude's steps count from 1 (第壱段); Rime's own step before them (the history search) is 第零段.
// A message sent during the turn isn't a step: it shows as the message it was (❯), where Claude got it.
const isStep = (s: Step) => !s.pre && !s.said
const stepNumber = (steps: Step[], i: number) => (steps[i].pre ? 0 : steps.slice(0, i + 1).filter(isStep).length)
const stepRows = (t: Turn) => t.steps!.map((s, i) => s.said ? `\n${echo(s.text)}` : stepRow(stepNumber(t.steps!, i), s.kanji, s.text, s.ms, (process.stdout.columns || 80) - 1, s.failed) + '\n').join('') + '\n'
const transcript = (ts: Turn[]) => ts.map(t => echo(t.user) + (t.steps?.length ? stepRows(t) : t.tools.map(c => toolLine(c)).join('')) + `${renderMarkdown(t.reply)}\n\n${stats(t)}`).join('')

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
const kn = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`)
const k = (s: string) => kn(tokens(s))
// What the turn really cost, from Claude: input over all steps (and how much of it came from the cache).
// WRITTEN (cache writes) and API_COST (the SDK's estimate at API prices) only on turns saved since 2026-12-13.
const used = (u: Turn['usage'] & {}) =>
  `${telemetry([['IN', kn(u.input)], ['CACHED', kn(u.cached)], ...(u.written !== undefined ? [['WRITTEN', kn(u.written)] as [string, string]] : []), ['OUT', kn(u.output)], ['STEPS', u.steps], ...(u.cost !== undefined ? [['API_COST', `$${u.cost.toFixed(2)}`] as [string, string]] : [])])}\n`
// Under each reply, live and when resumed: what the turn cost, then what the next call sends. Turns saved before
// the sizes line was (2026-12-13) show only the cost line.
const stats = (t: Turn) => {
  const rows = [t.usage && used(t.usage).trimEnd(), t.meter?.map(g => telemetry(g)).join(dim('  //  '))].filter(Boolean)
  return rows.length ? `${rows.join('\n')}\n\n` : ''
}
// Which Claude model does each job (ROLES in claude.ts) and at what effort, picked with /model and kept for every
// later session: settings model.<role> and effort.<role>.<model> (each model keeps its own effort, asked for
// 2026-12-13). Search stays the local embedder (shown, not selectable).
const roles = Object.keys(ROLES) as Role[]
const isEffort = (e?: string): e is Effort => EFFORTS.includes(e as Effort)
const choices = (r: Role): readonly ModelName[] => ROLES[r].choices
const modelOf = (r: Role): ModelName => {
  const m = store.getSetting(`model.${r}`) as ModelName
  return choices(r).includes(m) ? m : ROLES[r].model
}
const effortOf = (r: Role, m: ModelName): Effort | undefined => {
  const d = 'effort' in ROLES[r] ? (ROLES[r] as { effort: Effort }).effort : undefined
  if (!d) return undefined
  const e = store.getSetting(`effort.${r}.${m}`)
  return isEffort(e) ? e : d
}
let model = modelOf('main')
let effort = effortOf('main', model)!
const decided = () => {
  model = modelOf('main')
  effort = effortOf('main', model)!
  ui.header(header())
  ui.write(`${orangeDim('決定')} ${rolesLine()}  ${dim('saved for new sessions too')}\n\n`)
}
// Each role's model (and effort), as KEY:VALUE pairs: MAIN:OPUS/HIGH  EXPLORE:HAIKU/LOW …
const rolesLine = () => telemetry(roles.map(r => [ROLES[r].label, `${modelOf(r).toUpperCase()}${effortOf(r, modelOf(r)) ? `/${effortOf(r, modelOf(r))!.toUpperCase()}` : ''}`] as [string, string]))
// /model: the picker (design B, 2026-12-13); /model <name> [effort]: the main model directly (also when piped).
async function setModel(arg: string) {
  const [m, e] = arg.toLowerCase().split(/\s+/).filter(Boolean) as [ModelName | undefined, string | undefined]
  if (!m) {
    if (abort) return ui.write(`${alert(' 警告 ')} ${red('/model opens once Claude has finished.')}\n\n`) // it takes the input box's place
    const rows = roles.map(r => ({
      name: ROLES[r].label,
      at: choices(r).indexOf(modelOf(r)),
      options: choices(r).map(c => ({
        label: MODELS[c].label,
        level: effortOf(r, c) && EFFORTS.indexOf(effortOf(r, c)!),
        detail: telemetry([['COST', MODELS[c].cost.padEnd(3)]]) + (c === ROLES[r].model ? `  ${dim('DEFAULT')}` : ''),
      })),
    }))
    const p = await ui.pickModel([...rows, { name: 'SEARCH', at: 0, options: [{ label: 'BGE-SMALL 1.5', detail: dim('LOCAL  fixed') }] }], EFFORTS)
    // Cancelled: say what stays, like Claude Code's "Kept model as …" (a bare ❯ /model line looked broken, 2026-12-13).
    if (!p) return ui.write(`${orangeDim('決定')} ${rolesLine()}  ${dim('kept')}\n\n`)
    roles.forEach((r, i) => {
      store.setSetting(`model.${r}`, choices(r)[p.at[i]])
      choices(r).forEach((c, j) => p.levels[i][j] !== undefined && store.setSetting(`effort.${r}.${c}`, EFFORTS[p.levels[i][j]!]))
    })
    return decided()
  }
  if (!m || !choices('main').includes(m) || (e && !isEffort(e)))
    return ui.write(`${alert(' 警告 ')} ${red(`Unknown ${m && choices('main').includes(m) ? `effort ${e}` : `model ${m}`}.`)} Models: ${choices('main').join(', ')}; efforts: ${EFFORTS.join(', ')}.\n\n`)
  store.setSetting('model.main', m)
  if (isEffort(e)) store.setSetting(`effort.main.${m}`, e)
  decided()
}
// Every command is listed in DECISIONS.md ("Commands"); add it there when adding it here.
const commands: Command[] = [
  { name: '/exit', desc: 'Exit Rime', run: () => ui.close() },
  { name: '/model', desc: 'Choose the model and effort', run: setModel },
]

// The SDK's fixed part of every call (its prompt lines, the environment block, Rime's system prompt and tool
// schemas): ~2.2k (measured 2026-12-13), so the sync rate shows from the start. After each call, Claude's real
// count of the first step corrects the estimates: a big message sets the characters per token, a small one
// (mostly the fixed part) the fixed part.
let fixed = 2200
let recalled = 0 // tokens of relevant history the last call carried (automatic retrieval)

// What the next call sends (the fixed part + project memory + task state + last turns) against what an
// append-only agent would carry by now (the fixed part + every turn in full, real counts where Claude gave them).
function sizes() {
  const { parts, kept } = assemble(memory, state, turns)
  const sends = fixed + tokens(message(memory, state, turns, '')) + recalled
  return { parts, kept, sends, history: fixed + historyTokens(turns) }
}

function meter(): Turn['meter'] {
  const { parts, kept, sends, history } = sizes()
  return [[['SENDS', kn(sends)], ['FIXED', kn(fixed)], ['MEMORY', k(parts.memory)], ['STATE', k(parts.state)], ['RECALL', kn(recalled)], ['TURNS', `${k(parts.earlier + parts.turns)} (LAST ${kept}/${turns.length})`]], [['HISTORY', kn(history)]]]
}

// Right-aligned above the input, the sync rate: the share of the history the next call doesn't resend, in
// EVA-02 red (a full bar = Rime doing its job). The exact numbers are in the line under each reply.
// A new rate counts to its value over a second at 10 frames a second, like the response timer (from 0 the
// first time).
let shown = 0
let counting: NodeJS.Timeout | undefined
function showContext() {
  if (!turns.length) return
  const { sends, history } = sizes()
  const [from, to, start] = [shown, Math.max(0, 1 - sends / history), Date.now()]
  clearInterval(counting)
  const draw = () => {
    const f = Math.min(1, (Date.now() - start) / 1000)
    shown = from + (to - from) * f
    ui.corner(`${orange('SYNC')} ${bar(shown, 8, eva02)} ${styleText('bold', eva02(`${(shown * 100).toFixed(1)}%`))}`)
    if (f === 1) clearInterval(counting)
  }
  draw()
  counting = setInterval(draw, 100)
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

// Under the input, in blue, while a model downloads or turns are indexed (exactly as long as it lasts).
let downloading = '' // which model is downloading
const showStatus = () =>
  ui.status(downloading ? blue(`downloading ${downloading}…`) : left ? blue(`indexing ${left} turn${left === 1 ? '' : 's'}…`) : '')

// The model's recall tool: hybrid search over every session of every project, as short hit lines.
async function recall(query: string) {
  ui.status(blue('searching…'))
  const vector = vectors ? (await embed([query], true).catch(() => []))[0] : undefined
  showStatus()
  return store.search(query, undefined, 10, vector).map(hitLine).join('\n') || '(no matches)'
}

// One line per finished turn from Haiku, in the background.
// Turns older than the last few are then sent as these lines. A resumed session catches up, newest first.
let summarizing = false
async function summarizeTurns() {
  if (summarizing) return
  summarizing = true
  try {
    for (const t of store.unsummarized(id, KEEP_TURNS + SUMMARY_TURNS)) {
      const line = await summarize(t.text, MODELS[modelOf('summary')].id)
      if (!line) continue
      store.setSummary(t.id, line)
      const turn = turns.find(x => x.id === t.id)
      if (turn) turn.summary = line
    }
  } catch {
    // Haiku failed (offline, usage limit): those turns are just left out of "Earlier in this session"; retried next turn
  } finally {
    summarizing = false
  }
}


let abort: AbortController | undefined // the running turn; Esc aborts it

async function handle(line: string, images: Image[] = []) {
  if (line.startsWith('/')) {
    const c = commands.find(c => c.name === line.split(' ')[0])
    return c ? c.run(line.slice(c.name.length).trim()) : ui.write(`${alert(' 警告 ')} ${red(`Unknown command ${line}.`)} Type / to see the commands.\n\n`)
  }
  let last = '\n' // last character written, so a step row or error starts on its own line
  const out = (s: string, claude = false) => void (s && (ui.write(s, claude), (last = s.at(-1)!)))
  const own = () => (last === '\n' ? '' : '\n\n')
  // Finished steps (each thinking block, each tool run) become rows: ✓ 第壱段 思考 … 2.1 s. The reply starts
  // a blank line below them.
  let afterRow = false
  const width = () => (process.stdout.columns || 80) - 1
  const steps: Step[] = []
  const row = (s: Step) => (steps.push(s), out(own() + stepRow(stepNumber(steps, steps.length - 1), s.kanji, s.text, s.ms, width(), s.failed) + '\n'), (afterRow = true))
  abort = new AbortController()
  // 第零段: before Claude starts, this project's past turns relevant to the message (not the last turns, which
  // are sent anyway), at most 3, added under "# Relevant history".
  const searched = Date.now()
  ui.activity({ phase: 'running', tool: 'history', since: searched, step: 0, out: 0 }, 0)
  const vector = vectors ? (await embed([line], true).catch(() => []))[0] : undefined
  let related = store.related(line, project, vector, turns.slice(-KEEP_TURNS).map(t => t.id!), 10, GATE.loose)
  // The rerank model (Haiku by default) picks the turns that help, best first, at most 3; when it can't be reached
  // (offline, usage limit) the gate alone at its stricter cut (DECISIONS.md, 2026-12-13).
  if (related.length) {
    // The task state's goal line first, so "open it in my browser" means this task's "it": tested on the user's
    // first real session (2026-12-12), a game turn "open the game in my browser" fell from 0.98 to 0.17 while a
    // question about the game asked on purpose stayed at 0.99.
    // No state yet (Claude often sets it in the turn that asks): the previous message instead, 2026-12-13.
    const goal = state.split('\n').find(l => l.trim())?.trim() ?? turns.at(-1)?.user.slice(0, 300)
    const picked = await pickRelevant(goal ? `${goal}\n${line}` : line, related.map(relatedText), MODELS[modelOf('rerank')].id).catch(() => undefined)
    related = picked ? picked.map(i => related[i]) : related.filter(r => r.score >= GATE.cut)
  }
  related = related.slice(0, 3)
  recalled = relatedTokens(related)
  showStatus()
  row({ kanji: '検索', text: related.length ? `HISTORY  ${related.length} HIT${related.length > 1 ? 'S' : ''}  TOKENS:${recalled}` : 'HISTORY  NONE', ms: Date.now() - searched, pre: true })
  const sent = message(memory, state, turns, line, related)
  const r = await claudeTurn(
    sent,
    project,
    {
      activity: a => ui.activity(a, steps.filter(isStep).length + 1),
      thought: (summary, ms) => row({ kanji: '思考', text: headline(summary), ms, thought: summary }),
      text: s => (afterRow && ((afterRow = false), out('\n')), out(s, true)), // Claude's markdown, styled
      tool: (c, seen, ms, failed) =>
        row({ kanji: kanjiFor(c.name), text: `${c.name.toUpperCase()} ${c.input.split('\n')[0]}  LINES:${lines(c)}  MODEL_SEES:${count(seen)}`, ms, ...(failed && { failed }) }),
      ask: ui.ask,
      choose: ui.choose,
      memory: text => store.setState(project, null, (memory = text)),
      state: text => store.setState(project, id, (state = text)),
      recall,
      open: store.open,
      take: () =>
        ui.take().map(m => {
          steps.push({ kanji: '追加', text: m.line, ms: 0, said: m.full })
          out(`${last === '\n' ? '\n' : '\n\n'}${echo(m.line)}`)
          afterRow = false
          return { text: m.full, images: m.images }
        }),
    },
    abort,
    images,
    { model: MODELS[model].id, effort, explorer: MODELS[modelOf('explore')].id, explorerEffort: effortOf('explore', modelOf('explore')) },
  )
  abort = undefined
  if (r.error) out(`${own()}${alert(' 警告 ')} ${red(r.error)}\n`)
  if (!r.reply && !r.tools.length) return void ui.write('\n') // nothing happened (e.g. not signed in): nothing to save
  if (r.usage?.start) {
    // sent includes the relevant history
    if (sent.length > 4000 && r.usage.start > fixed) calibrate(sent.length, r.usage.start - fixed)
    else fixed = Math.max(0, r.usage.start - tokens(sent))
  }
  // What the turn added: the message, then every step's replies, tool calls and results (real, from Claude).
  const usage = r.usage && (({ added, ...u }) => u)(r.usage)
  const turn: Turn = { user: line, tools: r.tools, reply: r.reply || `(${r.error ?? 'no reply'})`, tokens: r.usage && r.usage.added + tokens(line), steps, ...(usage && { usage }) }
  turns.push(turn)
  turn.meter = meter()
  store.saveTurn(id, project, turn, branch)
  if (turns.length === 1) ui.header(header()) // saved: the session id can be resumed now
  void index().then(summarizeTurns)
  ui.write(`${own()}${stats(turn)}`)
  showContext()
}

// Like Claude Code: after exiting, say how to come back to this conversation.
const farewell = () => (turns.length ? `\n${dim('Resume this session with:')}\n${orange(`rime --resume ${id}`)}\n` : '')

const ui = startUI(commands, handle, farewell, () => abort?.abort(), turns.map(t => t.user)) // ↑ history: this session's messages only
// Header in Claude Code's place and shape. Logo: a hazard chip in EVA-02 colours (orange stripes, red
// chip with its green eyes, 霧氷 = "rime ice"). Beside it: name + version, KEY:VALUE telemetry, folder + branch.
// Redrawn when it changes: MODEL after /model, SESSION from NEW to the id once the first message is saved (only
// then can it be resumed). The 起動 boot line under it was removed on 2026-12-13 (asked).
const stripes = orange('╱'.repeat(8))
const header = () =>
  [
    ` ${stripes}   ${styleText('bold', 'RIME')} ${dim(`v${VERSION}`)}`,
    ` ${onRed(' ')}${eye('▪')}${onRed('霧氷')}${eye('▪')}${onRed(' ')}   ${telemetry([['BACKEND', 'CLAUDE'], ['MODEL', `${model.toUpperCase()}/${effort.toUpperCase()}`], ['SESSION', turns.length ? id.slice(0, 8) : 'NEW']])}`,
    ` ${stripes}   ${dim(branch ? `${folder} · ${branch}` : folder)}`,
  ].join('\n') + '\n\n'
ui.header(header())

// First run (or the file was deleted): fetch the search model in the background. Search is keywords only until it
// lands. Offline or failed: try again next start.
void (async () => {
  if (store.vectors && !vectors) {
    downloading = 'search model'
    ui.header(header())
    showStatus()
    await download().then(() => (vectors = true), () => {})
    ui.header(header())
    void index()
  }
  downloading = ''
  showStatus()
})()

// A resumed session opens with a title card, like an episode's: 第参話 = this folder's 3rd session.
if (resumed) ui.write(`${titleCard(store.sessions(project).find(r => r.id === id)!, (process.stdout.columns || 80) - 1)}\n\n`)
ui.write(transcript(turns))
showContext()
void index().then(summarizeTurns)
