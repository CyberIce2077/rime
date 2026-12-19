#!/usr/bin/env node
// Ryosanki: a model backend (today Claude through the Agent SDK, the user's own login) behind a Claude Code-style terminal UI, with sessions in SQLite
// and hybrid search (keywords + embeddings) over them. Each call sends system + project memory + task
// state + last turns with capped tool output, never the full history.
// Usage: ryosanki                  start a new session
//        ryosanki --resume [id]    resume a session (pick one if no id)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { styleText } from 'node:util'
import { HOME, moveOld } from './home.ts'
import { claudeTurn, EFFORTS, fromConn, MODELS, pickRelevant, ROLES, summarize, type Effort, type ModelName, type Role, type Usage } from './claude.ts'
import { assemble, calibrate, cap, historyTokens, RAW, type ModelTokens, KEEP_TURNS, message, OLD_LINES, relatedText, relatedTokens, SUMMARY_TURNS, tokens, type Image, type Step, type ToolCall, type Turn } from './context.ts'
import { download, embed, hasModel, MODEL } from './embed.ts'
import { attachJobs, jobsNote, onJobChange } from './jobs.ts'
import { listTasks, onTaskChange } from './tasks.ts'
import { ago, pickSession, titleCard } from './picker.ts'
import { check as macCheck } from './mac.ts'
import { approvedSkill, LOCKED, loadSkills, sourceOf } from './skills.ts'
import { addServer, clipboard, configs, connect, connectAll, importClaude, parseServerLine, setAsker, needsToken, parseToken, setEnv, signIn, TOKEN_ENV, USER_FILE, type Conn } from './mcp.ts'
import { GATE, hitLine, openStore } from './store.ts'
import { ADD, alert, computerKanji, green, kn, mcpMark, type ComputerRow, redrawStats, runtime, stats, bar, blue, clip, echo, eva02, eye, headline, kanjiFor, onRed, orange, orangeDim, red, renderMarkdown, startUI, stepRow, telemetry, type Command } from './ui.ts'

// A project is the folder Ryosanki starts in, like Claude Code. Everything (sessions, project memory, task
// state) lives in one database, ~/.ryosanki/ryosanki.db, so search works across sessions and projects and nothing
// lands inside the project's repo.
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string // was a constant that stayed 0.0.12 in the 0.0.13 release
const project = process.cwd()
const home = homedir()
const folder = project === home || project.startsWith(home + '/') ? '~' + project.slice(home.length) : project // as shown
moveOld() // once: ~/.rime from before the rename to Ryosanki (2026-12-19)
const store = openStore(join(HOME, 'ryosanki.db'))
// MCP (Ryosanki owns it, 2026-12-14; nothing from the Claude account: Claude is only the model API): Ryosanki's own servers
// (~/.ryosanki/mcp.json, imported once from Claude Code's), connected by Ryosanki in the background while the user types.
const imported = importClaude()
const mcpOff = () => JSON.parse(store.getSetting('mcp.off') ?? '[]') as string[]
let conns = connectAll(project, mcpOff())
// What the ops helpers get this turn: the connected servers.
// The config files can change while Ryosanki runs (2026-12-16: the main model added a server to ~/.ryosanki/mcp.json and /mcp
// never showed it): before each message and when /mcp opens, new servers are connected, removed ones closed, changed
// ones connected again; the rest keep their connection.
async function syncServers() {
  const list = await conns
  const off = mcpOff()
  const same = (c: Conn, config: unknown) => JSON.stringify(c.config) === JSON.stringify(config)
  const want = [...configs(project)]
  const next = want.map(([name, { source, config }]) => {
    const had = list.find(c => c.name === name)
    return had && had.source === source && same(had, config) ? had : off.includes(name) ? { name, source, config, status: 'off' as const, tools: [], reads: [] } : connect(name, source, config)
  })
  for (const c of list) if (!want.some(([n, { config }]) => n === c.name && same(c, config))) void c.client?.close()
  conns = Promise.all(next)
  await conns
}
const opsServers = async () => (await syncServers(), (await conns).filter(c => c.status === 'connected').map(fromConn))
process.on('exit', () => void conns.then(cs => cs.forEach(c => c.client?.close()))) // stdio servers end with their stdin anyway

const dim = (s: string) => styleText('dim', s)
const count = (s: string) => s.split('\n').length
// A tool call: its name as a label, the input, then the output's lines and what the model sees of them.
// LINES: the output's lines; for write, the lines of the file it wrote (its output is "wrote N lines").
const lines = (t: ToolCall) => Number((t.name === 'write' && t.output.match(/^wrote (\d+) lines$/)?.[1]) || count(t.output))
// seen: what the model got (later turns see every old output capped like this).
// A read image (readImage's text): IMAGE:3000×2000→1568×1045  KB:812 instead of line counts.
const imageOf = (t: ToolCall): [string, string][] | undefined => (m => m ? [['IMAGE', `${m[1] ?? '?'}${m[2] ? `→${m[2]}` : ''}`], ['KB', m[3]]] : undefined)(t.name === 'read' || t.name === 'computer' ? /^image(?: (\S+?)(?:, sent as (\S+))?)?, (\d+) KB/.exec(t.output) : null)
const toolLine = (t: ToolCall, seen = cap(t.output, OLD_LINES, OLD_LINES)) => `${dim('⏺')} ${orange(t.name.toUpperCase())} ${dim(t.input.split('\n')[0])}  ${telemetry(imageOf(t) ?? [['LINES', lines(t)], ['MODEL_SEES', count(seen)]])}\n`
// Saved steps come back as the rows they were (turns from before steps were saved show their tool lines).
// The main model's steps count from 1 (第壱段); Ryosanki's own step before them (the history search) is 第零段.
// A message sent during the turn isn't a step: it shows as the message it was (❯), where the main model got it.
const isStep = (s: Step) => !s.pre && !s.said
const stepNumber = (steps: Step[], i: number) => (steps[i].pre ? 0 : steps.slice(0, i + 1).filter(isStep).length)
const stepRows = (t: Turn) => t.steps!.map((s, i) => s.said ? `\n${echo(s.text)}` : stepRow(stepNumber(t.steps!, i), s.kanji, s.text, s.ms, (process.stdout.columns || 80) - 1, s.failed) + '\n').join('') + '\n'
const transcript = (ts: Turn[]) => ts.map(t => echo(t.user) + (t.steps?.length ? stepRows(t) : t.tools.map(c => toolLine(c)).join('')) + `${renderMarkdown(t.reply)}\n\n${stats(t)}`).join('')

let branch: string | undefined // the git branch, shown and filtered by in the resume picker
try {
  branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

// `ryosanki --resume` without an id opens the session picker, like Claude Code (piped input: the most recent).
const args = process.argv.slice(2)
// Anything else is an error that opens nothing, like Claude Code's (2026-12-17, the user: "ryosanki --resumme" opened a
// new session): `error: unknown option '--resumme'` and `(Did you mean --resume?)`.
const wrong = args[0] === '--resume' ? args[2] : args[0]
if (wrong !== undefined) {
  const near = (a: string, b: string) => { // edit distance at most 2
    let row = [...Array(b.length + 1).keys()]
    for (const [i, x] of [...a].entries()) row = row.reduce<number[]>((next, _, j) => [...next, j ? Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (x === b[j - 1] ? 0 : 1)) : i + 1], [])
    return row[b.length] <= 2
  }
  console.error(wrong.startsWith('-') ? `error: unknown option '${wrong}'${near(wrong, '--resume') ? '\n(Did you mean --resume?)' : ''}` : `error: unexpected argument '${wrong}'\nUsage: ryosanki [--resume [id]]`)
  process.exit(1)
}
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
    // Tools run in the folder Ryosanki starts in, so a session continues in its own folder.
    const dir = /^[\w./~-]+$/.test(picked.project) ? picked.project : `'${picked.project.replaceAll("'", `'\\''`)}'`
    process.stdout.write('\x1b[?1049l\x1b[?25h')
    console.log(`This session is from another folder. Resume it with:\n${orange(`cd ${dir} && ryosanki --resume ${picked.id}`)}`)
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
let chatSaved = !!resumed && store.chat(id).length > 0 // the conversation is in ryosanki.db (table chat): the session can be resumed
let prompted = false // a message went to the AI in this run: the session is saved from then on

let memory = store.getState(project, null) // shared by every session of this project
let state = store.getState(project, id) // this session's task state
const k = (s: string) => kn(tokens(s))
// Which model does each job (ROLES in claude.ts) and at what effort, picked with /model and kept for every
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
// Commands are global, not per session (2026-12-16, the user: "just like claude"): what /model or /permissions saved,
// in this window or another Ryosanki, is read again before every message and command.
const refresh = () => {
  model = modelOf('main')
  effort = effortOf('main', model)!
  ui.header(header())
  showBypass()
}
const decided = (before = '') => {
  refresh()
  ui.write(`${orangeDim('決定')} ${rolesLine()}  ${dim(rolesLine() === before ? 'kept' : 'saved for new sessions too')}\n\n`)
}
// Each role's model (and effort), as KEY:VALUE pairs: MAIN:OPUS/HIGH  EXPLORE:HAIKU/LOW …
const rolesLine = () => telemetry(roles.map(r => [ROLES[r].label, `${modelOf(r).toUpperCase()}${effortOf(r, modelOf(r)) ? `/${effortOf(r, modelOf(r))!.toUpperCase()}` : ''}`] as [string, string]))
// /model: the picker (design B, 2026-12-13); /model <name> [effort]: the main model directly (also when piped).
async function setModel(arg: string) {
  const [m, e] = arg.toLowerCase().split(/\s+/).filter(Boolean) as [ModelName | undefined, string | undefined]
  if (!m) {
    const rows = roles.map(r => ({
      name: ROLES[r].label,
      at: choices(r).indexOf(modelOf(r)),
      options: choices(r).map(c => ({
        label: MODELS[c].label,
        level: effortOf(r, c) && EFFORTS.indexOf(effortOf(r, c)!),
        detail: telemetry([['COST', MODELS[c].cost.padEnd(3)]]) + (c === ROLES[r].model ? `  ${dim('DEFAULT')}` : ''),
      })),
    }))
    const before = rolesLine()
    const p = await ui.pickModel([...rows, { name: 'SEARCH', at: 0, options: [{ label: 'BGE-SMALL 1.5', detail: dim('LOCAL  fixed') }] }], EFFORTS)
    // Cancelled: say what stays, like Claude Code's "Kept model as …" (a bare ❯ /model line looked broken, 2026-12-13).
    if (!p) return ui.write(`${orangeDim('決定')} ${rolesLine()}  ${dim('kept')}\n\n`)
    roles.forEach((r, i) => {
      store.setSetting(`model.${r}`, choices(r)[p.at[i]])
      choices(r).forEach((c, j) => p.levels[i][j] !== undefined && store.setSetting(`effort.${r}.${c}`, EFFORTS[p.levels[i][j]!]))
    })
    return decided(before)
  }
  if (!m || !choices('main').includes(m) || (e && !isEffort(e)))
    return ui.write(`${alert(' 警告 ')} ${red(`Unknown ${m && choices('main').includes(m) ? `effort ${e}` : `model ${m}`}.`)} Models: ${choices('main').join(', ')}; efforts: ${EFFORTS.join(', ')}.\n\n`)
  store.setSetting('model.main', m)
  if (isEffort(e)) store.setSetting(`effort.main.${m}`, e)
  decided()
}
// /skills (design A, 2026-12-14): every skill the agents can use, Space turns one on or off (saved in settings
// `skills.off` for every session); the job descriptions (main, ops, explore) are locked on. Tokens: what a skill adds
// to each call of its agent (always: its text; on demand: its line in the listing).
const skillsOff = () => JSON.parse(store.getSetting('skills.off') ?? '[]') as string[]
// 常時 always approve (2026-12-14): what the user allowed for this project, kept in settings `approved.<folder>`.
const approvedKey = `approved.${project}`
const approvals = () => JSON.parse(store.getSetting(approvedKey) ?? '[]') as string[]
const approve = (pattern: string) => void (approvals().includes(pattern) || store.setSetting(approvedKey, JSON.stringify([...approvals(), pattern])))
async function listSkills() {
  const all = [...loadSkills(project), ...(approvals().length ? [approvedSkill(approvals())] : [])].sort((a, b) => Number(!LOCKED.includes(a.name)) - Number(!LOCKED.includes(b.name)))
  const off = skillsOff()
  const agentW = Math.max(...all.map(s => s.agents.join(',').length))
  const rows = all.map(s => {
    const n = Math.ceil((s.always ? s.body : `- ${s.name}: ${s.description}`).length / 4) // prose: ~4 characters a token (tokens() is tuned to code)
    return {
      name: s.name, tokens: n, on: LOCKED.includes(s.name) || !off.includes(s.name), locked: LOCKED.includes(s.name),
      cols: `${s.agents.join(',').toUpperCase().padEnd(agentW)}  ${(s.always ? 'ALWAYS' : 'ON DEMAND').padEnd(9)}  ${sourceOf(s).padEnd(8)}  ${`~${n}`.padStart(5)}`,
      rules: [s.denied.length && `DENY:${s.denied.length}`, s.allowed.length && `ALLOW:${s.allowed.length}`].filter(Boolean).join(' '),
    }
  })
  const on = await ui.pickSkills(rows, '~/.ryosanki/skills · .ryosanki/skills')
  if (!on) return ui.write(rows.map(r => `${r.on ? '✓' : '○'} ${r.name}  ${r.cols}  ${r.rules}`).join('\n') + '\n\n') // piped: the list
  const next = rows.filter((r, i) => !on[i]).map(r => r.name)
  const changed = rows.flatMap((r, i) => (r.on !== on[i] ? [[r.name.toUpperCase(), on[i] ? 'ON' : 'OFF'] as [string, string]] : []))
  store.setSetting('skills.off', JSON.stringify(next))
  ui.write(`${orangeDim('決定')} ${changed.length ? telemetry(changed) : telemetry([['SKILLS', `${on.filter(Boolean).length}/${rows.length} ON`]])}  ${dim(changed.length ? 'saved for new sessions too' : 'kept')}\n\n`)
}
// /mcp (2026-12-14, like Claude Code's, in /skills' style): every server by source, Space on/off (settings `mcp.off`),
// Enter: a server's tools, or sign in (needs auth) / reconnect (failed).
const KIND = (c: Conn) => (c.config.url ? (c.config.type === 'sse' ? 'SSE' : 'HTTP') : 'STDIO')
const mcpNotes = new Map<string, string>() // a server's last problem shown in /mcp (e.g. no token in the clipboard)
async function mcpRows() {
  const off = mcpOff()
  const own = await conns
  const tools = (names: string[], reads: string[], desc = (_: string) => '') => names.map(n => `${reads.includes(n) ? 'READ' : 'ASK '}  ${n}${desc(n) ? `  ${desc(n)}` : ''}`)
  const nameW = Math.max(0, ...own.map(c => c.name.length))
  const counts = (n: number, r: number) => `${`${n} TOOLS`.padEnd(9)}  READ:${r} ASK:${n - r}`
  return [
    { section: '', name: 'ADD SERVER', key: ADD, on: true, cols: mcpNotes.get(ADD) ?? 'paste a command, URL or JSON from its instructions', tools: [] },
    ...own.map(c => ({
      section: c.source === 'USER' ? `USER  ${USER_FILE.replace(home, '~')}` : 'PROJECT  .ryosanki/mcp.json', name: c.name.padEnd(nameW), key: c.name, on: c.status !== 'off', state: c.status,
      cols: `${KIND(c).padEnd(9)}  ${{ connected: 'CONNECTED ', 'needs-auth': 'NEEDS AUTH', failed: 'FAILED    ', off: 'OFF       ' }[c.status]}  ${c.status === 'connected' && needsToken(c.config) ? `NO TOKEN  ENTER:PASTE TOKEN${mcpNotes.has(c.name) ? `  ${mcpNotes.get(c.name)}` : ''}` : c.status === 'connected' ? counts(c.tools.length, c.reads.length) : c.status === 'needs-auth' ? 'ENTER:SIGN IN' : c.status === 'failed' ? `ENTER:RECONNECT  ${c.error ?? ''}` : ''}`,
      tools: tools(c.tools.map(t => t.name), c.reads, n => c.tools.find(t => t.name === n)?.description?.split('\n')[0] ?? ''),
    })),
  ]
}
// + ADD SERVER (2026-12-14; the user left the design to me: paste what the server's instructions give, Ryosanki asks the
// rest in the 質問 box): parse the line, confirm the name and where it's for, save, connect (a remote one signs in).
// 協議 LET'S TALK FIRST here (no model is asking): close /mcp and hand it to the main model (picked 2026-12-15).
let mcpTalked = false
const talkInstead = (typed = '') => void ((mcpTalked = true), ui.prefill(`Help me add an MCP server: ${typed}`.trimEnd() + (typed ? '' : ' ')))
async function addFromMcp() {
  mcpNotes.delete(ADD)
  const [line] = await ui.choose([{ from: 'RYOSANKI', header: 'SERVER', question: "Paste the server's command, URL, `claude mcp add …` line or JSON from its instructions.", options: [] }])
  if (line?.talk) return talkInstead(line.text)
  const text = line?.text ?? ''
  if (!text) return
  const parsed = parseServerLine(text)
  if (!parsed) return void mcpNotes.set(ADD, `couldn't read that: ${clip(text, 40)}`)
  const kind = parsed.config.url ? (parsed.config.type === 'sse' ? 'SSE' : 'HTTP') : 'STDIO'
  const what = parsed.config.url ?? [parsed.config.command, ...(parsed.config.args ?? [])].join(' ')
  const [name, scope] = await ui.choose([
    { from: 'RYOSANKI', header: 'NAME', question: `${kind}: ${clip(what, 60)}\nName it:`, options: [{ label: parsed.name, description: 'from what you pasted (type another to rename)' }] },
    { from: 'RYOSANKI', header: 'SCOPE', question: 'For which projects?', options: [{ label: 'ALL PROJECTS', description: '~/.ryosanki/mcp.json' }, { label: 'THIS PROJECT', description: folder }] },
  ])
  if (name?.talk || scope?.talk) return talkInstead(text)
  if (!name || !scope) return
  const chosen = (name.text ?? name.picked[0] ?? parsed.name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
  try {
    addServer(chosen, parsed.config, scope.picked[0] === 'THIS PROJECT' ? 'project' : 'all', project)
  } catch (e) {
    return void mcpNotes.set(ADD, (e as Error).message)
  }
  const source = scope.picked[0] === 'THIS PROJECT' ? ('PROJECT' as const) : ('USER' as const)
  let conn = await connect(chosen, source, parsed.config)
  if (conn.status === 'needs-auth') conn = await signingIn(() => signIn(chosen, source, parsed.config, undefined, signing!.signal))
  conns = Promise.resolve([...(await conns), conn])
  ui.write(`${orangeDim('決定')} ${telemetry([['MCP', chosen.toUpperCase()], [kind, conn.status === 'connected' ? `CONNECTED  ${conn.tools.length} TOOLS` : conn.status.toUpperCase()]])}  ${dim(`saved in ${USER_FILE.replace(home, '~')}`)}\n\n`)
}
// The sign-in under way, so Esc in /mcp can cancel it.
let signing: AbortController | undefined
const signingIn = async (f: () => Promise<Conn>) => {
  signing = new AbortController()
  try { return await f() } finally { signing = undefined }
}
async function mcpAct(key: string, what: 'toggle' | 'enter') {
  if (key === ADD) return (await addFromMcp(), mcpRows())
  const off = mcpOff()
  const list = await conns
  const c = list.find(x => x.name === key)
  if (what === 'toggle') {
    const next = off.includes(key) ? off.filter(n => n !== key) : [...off, key]
    store.setSetting('mcp.off', JSON.stringify(next))
    if (c) {
      void c.client?.close()
      const fresh = next.includes(key) ? { ...c, status: 'off' as const, tools: [], reads: [], client: undefined } : await connect(c.name, c.source, c.config)
      conns = Promise.resolve(list.map(x => (x === c ? fresh : x)))
    }
  } else if (c && c.status === 'connected' && needsToken(c.config)) {
    // The browser extension's token, from the clipboard (copied on the extension's Manage clients page); never shown.
    const token = parseToken(clipboard())
    if (!token) mcpNotes.set(c.name, "the clipboard has no token: click the Playwright extension's icon → Manage clients → copy")
    else {
      mcpNotes.delete(c.name)
      const config = setEnv(c.name, project, TOKEN_ENV, token) ?? c.config
      void c.client?.close()
      const fresh = await connect(c.name, c.source, config)
      conns = Promise.resolve(list.map(x => (x === c ? fresh : x)))
    }
  } else if (c && (c.status === 'needs-auth' || c.status === 'failed')) {
    const fresh = c.status === 'needs-auth' ? await signingIn(() => signIn(c.name, c.source, c.config, undefined, signing!.signal)) : await connect(c.name, c.source, c.config)
    conns = Promise.resolve(list.map(x => (x === c ? fresh : x)))
  }
  return mcpRows()
}
async function listMcp() {
  await syncServers()
  const rows = await mcpRows()
  if (!(await ui.pickMcp(rows, mcpAct, () => signing?.abort()))) return ui.write(rows.filter(r => r.key !== ADD).map(r => `${mcpMark(r)} ${r.name}  ${r.cols}`).join('\n') + '\n\n') // piped: the list
  if (mcpTalked) return void (mcpTalked = false) // handed over to the main model: the input holds the message
  const now = (await mcpRows()).filter(r => r.key !== ADD) // the + ADD SERVER row isn't a server
  ui.write(`${orangeDim('決定')} ${telemetry([['MCP', `${now.filter(r => /CONNECTED /.test(r.cols)).length}/${now.length} CONNECTED`]])}  ${dim('saved for new sessions too')}\n\n`)
}
// /permissions (2026-12-14, picked: the mode only; bypass saved per project or everywhere): 標準 NORMAL asks before
// anything that isn't a read (提訴); 全承認 BYPASS approves every request without asking (skills' DENY rules still
// block, questions (質問) still ask), with a hazard line above the input and PERMISSIONS:BYPASS in the header.
const BYPASS_HERE = `permissions.bypass.${project}`
const BYPASS_ALL = 'permissions.bypass.all'
let bypassSession = false // 全承認 BYPASS · THIS SESSION: not saved, ends when Ryosanki exits
const bypassMode = () => (store.getSetting(BYPASS_ALL) === 'on' ? 'EVERYWHERE' : store.getSetting(BYPASS_HERE) === 'on' ? 'THIS PROJECT' : bypassSession ? 'THIS SESSION' : '')
const showBypass = () => ui.danger(bypassMode())
// The 提訴 request, or in bypass an approval without asking that still leaves its 決議 line.
const ask = (name: string, detail: string, always?: string, from?: string) =>
  bypassMode()
    ? (ui.write(`${orangeDim('決議')} ${alert(' 全承認 ')} auto-approved  ${dim(clip(`${name.toUpperCase()} ${detail.split('\n')[0]}`, 70))}${from ? dim(` · ${from}`) : ''}\n`), Promise.resolve({ ok: true }))
    : ui.ask(name, detail, always, from)
const MODES = ['normal', 'session', 'project', 'all'] as const
const MODE_NAMES = ['NORMAL', 'BYPASS · THIS SESSION', 'BYPASS · THIS PROJECT', 'BYPASS · EVERYWHERE']
async function permissions(arg: string) {
  const now = store.getSetting(BYPASS_ALL) === 'on' ? 3 : store.getSetting(BYPASS_HERE) === 'on' ? 2 : bypassSession ? 1 : 0
  const typed = MODES.indexOf(arg.trim().toLowerCase() as (typeof MODES)[number])
  if (arg.trim() && typed < 0) return ui.write(`${alert(' 警告 ')} ${red(`Unknown mode ${arg.trim()}.`)} Modes: ${MODES.join(', ')}.\n\n`)
  const i = typed >= 0 ? typed : await ui.pickMode(`${orange('権限')} ${styleText('bold', 'PERMISSIONS')} ${dim('·')} ${styleText('bold', 'THIS PROJECT')}`, [
    { label: '標準 NORMAL', detail: 'reads run freely, the rest asks (提訴)' },
    { label: '全承認 BYPASS · THIS SESSION', detail: 'every request approved without asking, until Ryosanki exits, not saved' },
    { label: '全承認 BYPASS · THIS PROJECT', detail: 'every request approved without asking, in this folder, saved' },
    { label: '全承認 BYPASS · EVERYWHERE', detail: 'every request approved without asking, every project and session, saved' },
  ], now)
  if (i === undefined) return ui.write(`${orangeDim('決定')} ${telemetry([['PERMISSIONS', MODE_NAMES[now]]])}  ${dim('kept')}\n\n`)
  store.setSetting(BYPASS_ALL, i === 3 ? 'on' : 'off')
  store.setSetting(BYPASS_HERE, i === 2 ? 'on' : 'off')
  bypassSession = i === 1
  showBypass()
  ui.write(`${orangeDim('決定')} ${telemetry([['PERMISSIONS', MODE_NAMES[i]]])}  ${dim(i === 1 ? 'until Ryosanki exits: requests run without asking' : i ? 'saved: requests run without asking' : 'saved: requests ask again')}\n\n`)
}
// /computer (2026-12-17, the user picked S-A R-A A-A from docs/computer-drafts.ts; the defaults for the rest): the tool's
// switch (global like every command, on unless turned off: the user, 2026-12-17, "the TOOL in COMPUTER should be ON by default"), each app's access in this project (settings
// computer.apps.<folder>: READ AND ACT, READ ONLY or NEVER, on or off, last use), and the apps approved until Ryosanki
// exits. One approval covers reading, screenshots and acting in an app (A-A); NEVER is refused even in bypass.
type AppAccess = { access: number; on: boolean; last?: string } // access: an index in ACCESS (0 act, 1 read, 2 never)
const appsKey = `computer.apps.${project}`
const savedApps = (): Record<string, AppAccess> => JSON.parse(store.getSetting(appsKey) ?? '{}')
const saveApps = (apps: Record<string, AppAccess>) => store.setSetting(appsKey, JSON.stringify(apps))
const sessionApps = new Map<string, string | undefined>() // approved until Ryosanki exits → last use
const computerOn = () => store.getSetting('computer.on') !== 'off'
const named = (app: string) => Object.keys(savedApps()).find(k => k.toLowerCase() === app.toLowerCase()) ?? [...sessionApps.keys()].find(k => k.toLowerCase() === app.toLowerCase()) ?? app
const computerAccess = {
  may(app: string, act: boolean) {
    const s = savedApps()[named(app)]
    if (s?.access === 2) return 'never' as const
    if (sessionApps.has(named(app)) || (s?.on && (s.access === 0 || !act))) return 'yes' as const
    return 'ask' as const
  },
  grant(app: string, always: boolean) {
    if (!always) return void sessionApps.set(named(app), undefined)
    saveApps({ ...savedApps(), [named(app)]: { access: 0, on: true } })
    sessionApps.delete(named(app))
  },
  used(app: string) {
    const now = new Date().toISOString()
    const apps = savedApps()
    if (sessionApps.has(named(app))) sessionApps.set(named(app), now)
    else if (apps[named(app)]) saveApps({ ...apps, [named(app)]: { ...apps[named(app)], last: now } })
  },
}
const TERMINAL = ({ Apple_Terminal: 'Terminal', 'iTerm.app': 'iTerm', vscode: 'Visual Studio Code', WezTerm: 'WezTerm', ghostty: 'Ghostty' } as Record<string, string>)[process.env.TERM_PROGRAM ?? ''] ?? 'your terminal'
const appsLine = () => {
  const all = [...Object.entries(savedApps()).map(([k, v]) => [k, v.access] as const), ...[...sessionApps.keys()].map(k => [k, 0] as const)]
  const n = all.filter(a => a[1] !== 2).length
  return [`${n} APP${n === 1 ? '' : 'S'} ALLOWED`, all.some(a => a[1] === 2) && `${all.filter(a => a[1] === 2).length} NEVER`].filter(Boolean).join(' · ')
}
async function computerScreen() {
  if (process.platform !== 'darwin') return ui.write(`${alert(' 警告 ')} ${red('/computer needs macOS.')}\n\n`)
  let perms: { accessibility: boolean; screenRecording: boolean }
  try {
    perms = await macCheck() // the first time, builds the helper (about 2 s)
  } catch (e) {
    return ui.write(`${alert(' 警告 ')} ${red(`/computer: ${(e as Error).message}`)}\n\n`)
  }
  const before = savedApps()
  const wasOn = computerOn()
  const pad = (t: string, n: number) => t.padEnd(n)
  const PERMS = [
    { key: 'perm.ax', label: 'ACCESSIBILITY', ok: perms.accessibility, what: 'read windows, press, type, keys', pane: 'Privacy_Accessibility', name: 'Accessibility' },
    { key: 'perm.sr', label: 'SCREEN RECORDING', ok: perms.screenRecording, what: 'window screenshots', pane: 'Privacy_ScreenCapture', name: 'Screen Recording' },
  ]
  const view = () => {
    const apps = savedApps()
    const rows: ComputerRow[] = [
      ...PERMS.map(p => ({ section: `MACOS  permissions for ${TERMINAL}, the app Ryosanki runs in`, key: p.key, mark: p.ok ? green('✓') : red('✗'), text: `${pad(p.label, 18)}${pad(p.ok ? 'GRANTED' : 'MISSING', 9)}${p.ok ? '' : 'ENTER:OPEN SYSTEM SETTINGS · '}${p.what}` })),
      { section: 'TOOL  its description goes to the main model only while on', key: 'tool', mark: computerOn() ? green('✓') : dim('○'), text: `${pad('COMPUTER', 18)}${pad(computerOn() ? 'ON' : 'OFF', 9)}the main model may read and drive the apps below`, off: !computerOn() },
    ]
    const section = 'APPS  Space on/off · Enter: access or remove · a new app asks first (提訴)'
    for (const [name, a] of Object.entries(apps))
      rows.push({ section, key: name, access: a.access, off: !a.on && a.access !== 2, mark: a.access === 2 ? red('✗') : a.on ? green('✓') : dim('○'), text: `${pad(name, 11)}${pad(['READ+ACT', 'READ ONLY', 'NEVER'][a.access], 11)}${pad('ALWAYS · THIS PROJECT', 23)}${a.access === 2 ? 'refused without asking' : a.on ? (a.last ? `LAST:${ago(a.last, Date.now(), true)}` : '') : 'OFF · asks again'}` })
    for (const [name, last] of sessionApps) rows.push({ section, key: name, access: 0, mark: green('✓'), text: `${pad(name, 11)}${pad('READ+ACT', 11)}${pad('THIS SESSION', 23)}${last ? `LAST:${ago(last, Date.now(), true)}` : ''}` })
    if (rows.length === 3) rows.push({ section, key: '', mark: ' ', text: 'none yet: the first time the main model wants an app, it asks', off: true })
    const missing = PERMS.filter(p => !p.ok).map(p => `${p.label} MISSING`)
    return { rows, footer: [...missing, appsLine()].join(' · ') }
  }
  const act = (key: string, what: 'toggle' | 'enter' | number) => {
    const p = PERMS.find(x => x.key === key)
    if (p) {
      if (p.ok) return
      execFileSync('open', [`x-apple.systempreferences:com.apple.preference.security?${p.pane}`])
      return `Privacy & Security › ${p.name}: turn on ${TERMINAL}, then quit and reopen it`
    }
    if (key === 'tool') return void store.setSetting('computer.on', computerOn() ? 'off' : 'on')
    if (!key) return
    const apps = savedApps()
    if (typeof what === 'number') {
      sessionApps.delete(key)
      if (what === 3) delete apps[key]
      else apps[key] = { ...apps[key], access: what, on: true }
      return void saveApps(apps)
    }
    if (sessionApps.has(key)) return void sessionApps.delete(key) // Space on an app approved until exit: asks again
    if (apps[key] && apps[key].access !== 2) saveApps({ ...apps, [key]: { ...apps[key], on: !apps[key].on } })
  }
  if (!(await ui.pickComputer(view, act))) {
    // piped: the permissions and the list
    return ui.write(view().rows.map(r => `${r.mark} ${r.text}`).join('\n') + '\n\n')
  }
  const after = savedApps()
  const changed = Object.keys({ ...before, ...after }).filter(k => JSON.stringify({ ...before[k], last: 0 }) !== JSON.stringify({ ...after[k], last: 0 }))
  const word = (k: string) => (after[k] ? (after[k].access === 2 ? 'NEVER' : !after[k].on ? 'OFF' : ['READ+ACT', 'READ ONLY'][after[k].access]) : 'REMOVED')
  ui.write(`${orangeDim('決定')} ${telemetry([['COMPUTER', computerOn() ? 'ON' : 'OFF'], ...changed.map(k => [k.toUpperCase(), word(k)] as [string, string])])}  ${dim(computerOn() === wasOn && !changed.length ? 'kept' : changed.length ? 'saved; apps for this project' : 'saved')}\n\n`)
}
// /settings (2026-12-15, the user: "a new screen; auto continue on by default; loop check always on, and in settings"):
// switches saved in settings for every project and session, both on unless turned off.
const MAX_HANDOVERS = 5 // auto continue's turns in a row (see handle)
const SETTINGS = [
  { key: 'auto.continue', label: 'AUTO CONTINUE', detail: `at the step or context limit, save the task and go on in a new turn (${MAX_HANDOVERS} in a row at most)` },
  { key: 'loop.check', label: 'LOOP CHECK', detail: 'stop a turn that runs the same tool with the same input and result 3 times in a row' },
]
const setting = (key: string) => store.getSetting(key) !== 'off'
const settingsLine = () => telemetry(SETTINGS.map(x => [x.label, setting(x.key) ? 'ON' : 'OFF'] as [string, string]))
async function settings() {
  const before = settingsLine()
  const on = await ui.pickToggles(`${orange('設定')} ${styleText('bold', 'SETTINGS')}`, SETTINGS, SETTINGS.map(x => setting(x.key)))
  on?.forEach((v, i) => store.setSetting(SETTINGS[i].key, v ? 'on' : 'off'))
  ui.write(`${orangeDim('決定')} ${settingsLine()}  ${dim(on && settingsLine() !== before ? 'saved for new sessions too' : 'kept')}\n\n`)
}
// Every command is listed in DECISIONS.md ("Commands"); add it there when adding it here.
const commands: Command[] = [
  { name: '/exit', desc: 'Exit Ryosanki', run: () => ui.close() },
  { name: '/model', desc: 'Choose the model and effort', run: setModel },
  { name: '/skills', desc: 'See and turn on or off the skills the agents use', run: listSkills },
  { name: '/mcp', desc: 'See, add, sign in to and turn on or off the MCP servers', run: listMcp },
  { name: '/permissions', desc: 'Ask before actions, or approve everything (bypass)', run: permissions },
  { name: '/settings', desc: 'Auto continue and the loop check', run: settings },
  { name: '/computer', desc: 'Let the main model read and drive Mac apps, and which apps', run: computerScreen },
]

// The SDK's fixed part of every call (its prompt lines, the environment block, Ryosanki's system prompt and tool
// schemas): ~2.2k (measured 2026-12-13), so the sync rate shows from the start. After each call, the backend's real
// count of the first step corrects the estimates: a big message sets the characters per token, a small one
// (mostly the fixed part) the fixed part.
let fixed = 2200
let recalled = 0 // tokens of relevant history the last call carried (automatic retrieval)

// What the next call sends (the fixed part + project memory + task state + last turns) against what an
// append-only agent would carry by now (the fixed part + every turn in full, real counts where the backend gave them).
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
// EVA-02 red (a full bar = Ryosanki doing its job). The exact numbers are in the line under each reply.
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
// is in the database, so whatever is left when Ryosanki exits continues next time; the embedder exits with Ryosanki.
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
      const { line, models } = await summarize(t.text, MODELS[modelOf('summary')].id)
      store.addModels(t.id, models)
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
// Auto continue (2026-12-15): a turn that hit its limit goes on in a new turn by itself, at most MAX_HANDOVERS in a row
// (a task that never finishes would hand over forever: that's a bigger loop); a message from the user starts the count again.
let handovers = 0
const continueLine = (why: string) => `Continue the task from where the last turn stopped (Ryosanki handed over: ${why.toLowerCase()}).`

async function handle(line: string, images: Image[] = [], auto = false) {
  refresh()
  if (line.startsWith('/')) {
    const c = commands.find(c => c.name === line.split(' ')[0])
    return c ? c.run(line.slice(c.name.length).trim()) : ui.write(`${alert(' 警告 ')} ${red(`Unknown command ${line}.`)} Type / to see the commands.\n\n`)
  }
  if (!auto) handovers = 0
  // The first message to the AI saves the session and gives it its id at once, not when the turn ends (2026-12-16: the
  // header still said SESSION:NEW while the main model was asking its questions).
  if (!prompted) (prompted = true), flushChat(), ui.header(header())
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
  // 第零段: before the main model starts, this project's past turns relevant to the message (not the last turns, which
  // are sent anyway), at most 3, added under "# Relevant history".
  const searched = Date.now()
  let reranked: ModelTokens[] = [] // the history search's Haiku call, counted with the turn
  ui.activity({ phase: 'running', tool: 'history', since: searched, step: 0, out: 0 }, 0)
  const vector = vectors ? (await embed([line], true).catch(() => []))[0] : undefined
  let related = store.related(line, project, vector, turns.slice(-KEEP_TURNS).map(t => t.id!), 10, GATE.loose)
  // The rerank model (Haiku by default) picks the turns that help, best first, at most 3; when it can't be reached
  // (offline, usage limit) the gate alone at its stricter cut (DECISIONS.md, 2026-12-13).
  if (related.length) {
    // The task state's goal line first, so "open it in my browser" means this task's "it": tested on the user's
    // first real session (2026-12-12), a game turn "open the game in my browser" fell from 0.98 to 0.17 while a
    // question about the game asked on purpose stayed at 0.99.
    // No state yet (the main model often sets it in the turn that asks): the previous message instead, 2026-12-13.
    const goal = state.split('\n').find(l => l.trim())?.trim() ?? turns.at(-1)?.user.slice(0, 300)
    const picked = await pickRelevant(goal ? `${goal}\n${line}` : line, related.map(relatedText), MODELS[modelOf('rerank')].id).catch(() => undefined)
    if (picked) reranked = picked.models
    related = picked ? picked.picks.map(i => related[i]) : related.filter(r => r.score >= GATE.cut)
  }
  related = related.slice(0, 3)
  recalled = relatedTokens(related)
  showStatus()
  row({ kanji: '検索', text: related.length ? `HISTORY  ${related.length} HIT${related.length > 1 ? 'S' : ''}  TOKENS:${recalled}` : 'HISTORY  NONE', ms: Date.now() - searched, pre: true })
  const sent = message(memory, state, turns, line, related, jobsNote())
  const r = await claudeTurn(
    sent,
    project,
    {
      activity: a => ui.activity(a, steps.filter(isStep).length + 1),
      thought: (summary, ms) => row({ kanji: '思考', text: headline(summary), ms, thought: summary }),
      text: s => (afterRow && ((afterRow = false), out('\n')), out(s, true)), // The main model's markdown, styled
      tool: (c, seen, ms, failed) =>
        c.name === 'computer' // R-A: LIST Notes  ELEMENTS:38 · PRESS Notes › Record · SCREENSHOT Notes  IMAGE:1280×800
          ? row({ kanji: computerKanji(c.input), text: `${c.input}${failed ? `  ${c.output.replace(/^Error: /, '').split('\n')[0]}` : (m => (m ? `  ELEMENTS:${m[1]}  MODEL_SEES:${count(seen)}` : ''))(/^(\d+) elements in /.exec(c.output)) + (imageOf(c) ? `  ${imageOf(c)!.map(p => p.join(':')).join('  ')}` : '')}`, ms, ...(failed && { failed }) })
          : row({ kanji: kanjiFor(c.name), text: `${c.name.toUpperCase()} ${c.input.split('\n')[0]}  ${imageOf(c)?.map(p => p.join(':')).join('  ') ?? `LINES:${lines(c)}  MODEL_SEES:${count(seen)}`}`, ms, ...(failed && { failed }) }),
      ask,
      approve,
      choose: ui.choose,
      memory: text => store.setState(project, null, (memory = text)),
      state: text => store.setState(project, id, (state = text)),
      recall,
      open: store.open,
      take: () =>
        ui.take().map(m => {
          steps.push({ kanji: '追加', text: m.line, ms: 0, said: m.full })
          out(`${last === '\n' ? '\n' : '\n\n'}${echo(m.shown)}`)
          afterRow = false
          return { text: m.full, images: m.images }
        }),
      notice: text => out(`${own()}${orangeDim('引継')} ${telemetry([[text.split('  ')[0], text.split('  ').slice(1).join('  ')]])}  ${dim('asked the main model to save its progress')}\n`),
    },
    abort,
    images,
    { model: MODELS[model].id, effort, explorer: MODELS[modelOf('explore')].id, explorerEffort: effortOf('explore', modelOf('explore')), ops: { servers: await opsServers(), model: MODELS[modelOf('ops')].id, effort: effortOf('ops', modelOf('ops'))! }, skillsOff: skillsOff(), approved: approvals(), loopCheck: setting('loop.check'), ...(computerOn() && process.platform === 'darwin' && { computer: computerAccess }) },
  )
  abort = undefined
  if (r.error) out(`${own()}${alert(' 警告 ')} ${red(r.error)}\n`)
  // Every turn is saved, a cut-off or failed one too (Esc, an error, not signed in: its message, what it did, the calls
  // it left running, the tokens so far, and the reason in the reply), so no data goes missing (2026-12-14, asked).
  if (!r.reply && !r.tools.length && !r.error && !r.handover) return void ui.write('\n') // nothing happened at all
  if (r.usage?.start) {
    // sent includes the relevant history
    if (sent.length > 4000 && r.usage.start > fixed) calibrate(sent.length, r.usage.start - fixed)
    else fixed = Math.max(0, r.usage.start - tokens(sent))
  }
  // What the turn added: the message, then every step's replies, tool calls and results (real, from the backend).
  const usage = r.usage && { ...(({ added, ...u }) => u)(r.usage), models: [...reranked, ...(r.usage.models ?? [])], ms: Date.now() - searched }
  // A cut-off turn says so in the saved reply (2026-12-14: an interrupted turn was saved as "I'll open Teams…" and read
  // as done by the next turns and by history search).
  const go = !!r.handover && setting('auto.continue') && handovers < MAX_HANDOVERS
  const why = r.handover && (go ? `continuing in a new turn (${handovers + 1} of ${MAX_HANDOVERS})` : setting('auto.continue') ? `${MAX_HANDOVERS} handovers in a row; send a message to continue` : 'auto continue is off (/settings); send a message to continue')
  const note = r.error ? `(${r.error.replace(/\.$/, '')}: the turn stopped here.)` : r.handover ? `(${r.handover}: the turn stopped here; ${why}.)` : ''
  const reply = [r.reply, note].filter(Boolean).join('\n\n') || '(no reply)'
  const final = [r.final, note].filter(Boolean).join('\n\n')
  const turn: Turn = { user: line, tools: r.tools, reply, ...(final && final !== reply && { final }), tokens: r.usage && r.usage.added + tokens(line), steps, ...(usage && { usage }) }
  turns.push(turn)
  turn.meter = meter()
  store.saveTurn(id, project, turn, branch)
  if (turns.length === 1) ui.header(header()) // saved: the session id can be resumed now
  void index().then(summarizeTurns)
  ui.write(`${own()}${stats(turn)}`)
  showContext()
  if (!r.handover) return
  ui.write(`${orangeDim('引継')} ${telemetry([['HANDOVER', r.handover]])}  ${dim(why!)}\n\n`)
  if (!go) return
  handovers++
  const next = continueLine(r.handover)
  ui.write(echo(next))
  return handle(next, [], true)
}

// Like Claude Code: after exiting, say how to come back to this conversation.
const farewell = () => (turns.length ? `\n${dim('Resume this session with:')}\n${orange(`ryosanki --resume ${id}`)}\n` : '')

const ui = startUI(commands, handle, farewell, () => abort?.abort(), turns.map(t => t.user)) // ↑ history: this session's messages only
setAsker(ui.choose) // MCP servers' questions (elicitation) go to the 質問 box
// A line in the chat for every change to a job (C-A, picked 2026-12-15 from docs/exit-drafts.ts): 決定 when the user did
// it, 監視 when the job or the main model did. The main model hears every change in its next message (# Background jobs)
// and is woken only when a job ends or fails by itself while Ryosanki is open (a new turn when idle, like Claude Code).
onJobChange(e => {
  const time: [string, string] = ['TIME', runtime(e.ms)]
  const name = clip(e.title, 60)
  const line = (kanji: string, what: string, pairs: [string, string][], note = '') => ui.write(`${orangeDim(kanji)} ${telemetry([[`JOB ${e.id}`, what], ...pairs])}  ${dim(name + (note ? ` · ${note}` : ''))}\n\n`)
  if (e.kind === 'started') return line('監視', 'STARTED', [], `${e.title === e.command.split('\n')[0] ? '' : `${clip(e.command.split('\n')[0], 60)} · `}by MAIN`)
  if (e.kind === 'attached') return line('監視', 'ATTACHED', [time], 'left running last time, found again')
  if (e.kind === 'stopped') return e.by === 'user' ? line('決定', 'STOPPED BY YOU', [time], 'X in the jobs panel') : line('監視', 'STOPPED BY MAIN', [time], 'the job tool')
  line('監視', e.kind === 'failed' ? 'FAILED' : 'ENDED', [time, ['EXIT', e.exit]], e.away ? 'while Ryosanki was closed' : '')
  if (!e.away) ui.send(`(From Ryosanki, not the user) Background job ${e.id} ${e.kind} (exit ${e.exit}): ${clip(e.title, 120)}. Read its output with the job tool and carry on or report.`)
})
// Background helper tasks, the same C-A lines with HELPER (picked 2026-12-15, docs/helpers-drafts.ts). When one ends or
// fails, the main model gets its answer as a message (a new turn when idle); stopped by the user, it hears it next time.
onTaskChange(e => {
  const name = clip(e.title, 60)
  const line = (kanji: string, what: string, pairs: [string, string][], note = '') => ui.write(`${orangeDim(kanji)} ${telemetry([[`HELPER ${e.id}`, what], ...pairs])}  ${dim(name + (note ? ` · ${note}` : ''))}\n\n`)
  const time: [string, string] = ['TIME', runtime(e.ms)]
  if (e.kind === 'started') return line('監視', 'STARTED', [], `${e.who} · by MAIN${listTasks().find(t => t.id === e.id)?.state === 'wait' ? ' · queued' : ''}`)
  if (e.kind === 'stopped') return line('決定', 'STOPPED BY YOU', [time], 'X in the panel')
  const answer = e.answer.split(RAW)[0].trim()
  if (e.kind === 'failed') line('監視', 'FAILED', [time], clip(answer.split('\n')[0], 60))
  else line('監視', 'ENDED', [time, ['TOKENS', kn(e.tokens)]])
  ui.send(`(From Ryosanki, not the user) Background helper ${e.id} (${e.who}) ${e.kind}: ${clip(e.title, 120)}. Its answer:\n\n${answer.length > 4000 ? answer.slice(0, 4000) + '\n[answer cut: open helper ' + e.id + ' for all of it]' : answer}${e.answer.includes(RAW) ? `\n[full output: open helper ${e.id}]` : ''}\n\nCarry on with it or report it to the user.`)
})
// Header in Claude Code's place and shape. Logo: a hazard chip in EVA-02 colours (orange stripes, red
// chip with its green eyes, 量産機 = "mass-production unit"; 霧氷 "rime ice" until the rename, 2026-12-19). Beside it: name + version, KEY:VALUE telemetry, folder + branch.
// Redrawn when it changes: MODEL after /model, SESSION from NEW to the id once the first message is saved (only
// then can it be resumed). The 起動 boot line under it was removed on 2026-12-13 (asked).
const stripes = orange('╱'.repeat(10)) // as wide as the chip: 1 + 1 + 6 (量産機) + 1 + 1 cells
const header = () =>
  [
    ` ${stripes}   ${styleText('bold', 'RYOSANKI')} ${dim(`v${VERSION}`)}`,
    ` ${onRed(' ')}${eye('▪')}${onRed('量産機')}${eye('▪')}${onRed(' ')}   ${telemetry([['BACKEND', 'CLAUDE'], ['MODEL', `${model.toUpperCase()}/${effort.toUpperCase()}`], ['SESSION', turns.length || chatSaved ? id.slice(0, 8) : 'NEW']])}`,
    ` ${stripes}   ${dim(branch ? `${folder} · ${branch}` : folder)}`,
  ].join('\n') + '\n\n'
ui.header(header())
showBypass()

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
// The conversation is saved as shown (table chat, 2026-12-15: the user: "everything in the ryosanki chat should go in the
// db" — commands, their output, approvals, answers and notices were lost on resume, which rebuilt only the turns).
// Pieces are joined while they're the same kind and saved every 500 ms and on exit. Resuming replays them; a session
// from before (no chat saved) is rebuilt from its turns once and that is saved, so it's complete from then on.
const pending: { text: string; md: boolean }[] = []
let flushTimer: NodeJS.Timeout | undefined
// A new session is saved, and gets its id, when the user first prompts the AI (2026-12-16, the user: "a new session should
// have id only after we prompt the ai"): until then the chat waits here, so a few commands and /exit leave nothing
// behind; the first message takes the commands before it along.
function flushChat() {
  flushTimer = undefined
  if (!pending.length || (!turns.length && !chatSaved && !prompted)) return
  const pieces = pending.splice(0)
  store.addChat(id, project, branch, pieces)
  if (!chatSaved) (chatSaved = true), ui.header(header()) // saved: the session can be resumed now
}
const recordChat = (text: string, md: boolean) => {
  if (!text) return // nothing shown: no session is started by an empty write
  const last = pending.at(-1)
  if (last && last.md === md) last.text += text
  else pending.push({ text, md })
  flushTimer ??= setTimeout(flushChat, 500)
}
process.on('exit', flushChat)
const withLine = turns.filter(t => t.usage)
if (chatSaved) for (const p of store.chat(id)) ui.write(p.md ? p.text : redrawStats(p.text, withLine), p.md)
else {
  ui.recorder(recordChat)
  ui.write(transcript(turns))
}
ui.recorder(recordChat)
attachJobs(project) // jobs left running here last time (放置 at exit): back in the list, with an ATTACHED line
if (imported) ui.write(`${orangeDim('接続')} ${telemetry([['MCP', `${imported} SERVERS IMPORTED`]])}  ${dim(`from Claude Code to ${USER_FILE.replace(home, '~')}; Ryosanki reads only its own file from now on`)}\n\n`)
showContext()
void index().then(summarizeTurns)
