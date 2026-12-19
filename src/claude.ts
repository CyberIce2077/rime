// Claude backend: one Agent SDK query per user message, signed in with the user's own Claude login.
// Ryosanki owns the context (system prompt + project memory + task state + last turns, assembled fresh) and
// the tools: Claude Code's built-in tools, MCP servers, claude.ai connectors and settings are all off, so
// every tool output passes through Ryosanki and is capped before the model sees it. Within a turn the SDK
// runs its own loop (steps append); between turns Ryosanki rebuilds the prompt.
// ponytail: no per-step stubbing (maxTurns: 1 + sessionStore) yet; add when browser screenshots land.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { createSdkMcpServer, query, tool, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { approvedSkill, APPROVED, bashPattern, forAgent, loadSkills, type Skill } from './skills.ts'
import { looksRead, type Conn } from './mcp.ts'
import { BASH_MAX, BASH_TIMEOUT, readJob, run, startJob } from './jobs.ts'
import { startTask, taskAnswer, type TaskCtl } from './tasks.ts'
import { ACTIONS, callLine, computer, LOOKS } from './mac.ts'
import { cap, page, RAW, repeats, type Answer, type Called, type Decision, type ModelTokens, type Image, type Question, type ToolCall, type Usage as TurnUsage } from './context.ts'

// Every SDK call: no claude.ai connectors, no Claude Code auto memory, 5-minute cache (reasons at the main query), and
// never auto-compact: Ryosanki rebuilds each turn from its own memory, so a turn that fills the window stops, is saved
// and the next turn starts fresh, the same with any provider (DECISIONS.md, 2026-12-15).
const SDK_SETTINGS = { disableClaudeAiConnectors: true, autoMemoryEnabled: false, promptCacheTtl: '5m', autoCompactEnabled: false } as const
// Limits of one turn (2026-12-15, the user: hand over to the next turn instead of compacting). From step WRAP_STEPS of
// MAX_STEPS, or once a step's input passes WRAP_AT of the window, the main model is asked (with the next tool result) to
// save its progress with update_state and end with CONTINUE_MARK; at STOP_AT of the window Ryosanki stops the turn itself.
// Either way the turn comes back with handover set, and main.ts starts a fresh turn (auto continue, /settings).
// MAX_STEPS is the runaway guard; the loop check (LOOP_REPEATS) stops a turn that is going in circles.
const MAX_STEPS = 100
const WRAP_STEPS = 90
const WRAP_AT = 0.75
const STOP_AT = 0.9
// The window those shares are of: at most 200k, what the guard was designed for. The SDK reports 1M for Opus 5.5, so
// it would wrap at 750k and never fired (the cryo session's turn 1 reached about 230k, 2026-12-17). A handover costs
// one fresh message (~15–30k written); past 150k each step re-reads that much more from the cache (DECISIONS.md, 2026-12-19).
const WINDOW_CAP = 200_000
const LOOP_REPEATS = 3
export const CONTINUE_MARK = '[continue]'
const wrapUp = (why: string) =>
  `(From Ryosanki, not the user: this turn is near its limit: ${why}. If the task is finished, finish as usual. If not, call update_state with what is done and exactly what comes next, then stop and end your reply with the line ${CONTINUE_MARK}: Ryosanki goes on in a fresh turn with your task state.)`

// The models Ryosanki offers (/model); the default is Sonnet: in the tests of 2026-12-13 it did everything Opus did at
// ~40% of the cost and ~55% of the time (DECISIONS.md, "Orchestration with Claude models").
export const MODELS = {
  haiku: { id: 'claude-haiku-5-5', label: 'HAIKU 5.5', cost: '¢', speed: 'FAST' },
  sonnet: { id: 'claude-sonnet-5-5', label: 'SONNET 5.5', cost: '$', speed: 'FAST' },
  opus: { id: 'claude-opus-5-5', label: 'OPUS 5.5', cost: '$$$', speed: 'SLOW' },
} as const
export type ModelName = keyof typeof MODELS
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]
// The jobs Ryosanki gives Claude models, each picked in /model (design B, 2026-12-13): main runs the turn; explore reads
// and greps for it (the explore tool); summary writes one line per turn; rerank picks the past turns worth sending.
// effort: the default for roles whose effort matters. Summary and rerank have none (removed again 2026-12-13): one short
// step with a one-line or one-array answer, low effort changed nothing (1.97 vs 1.98 s), and the rerank test ran without.
export const ROLES = {
  // Opus 5.5 at medium, like Claude Code's default (the user, 2026-12-16; was Sonnet high).
  main: { label: 'MAIN', choices: ['sonnet', 'opus'], model: 'opus', effort: 'medium' },
  explore: { label: 'EXPLORE', choices: ['haiku', 'sonnet'], model: 'haiku', effort: 'low' },
  // Haiku: all 3 real asks right (Linear, Outlook, Teams), Sonnet 9–36× the cost and no faster (DECISIONS.md, 2026-12-14).
  ops: { label: 'OPS', choices: ['haiku', 'sonnet'], model: 'haiku', effort: 'low' },
  summary: { label: 'SUMMARY', choices: ['haiku', 'sonnet'], model: 'haiku' },
  rerank: { label: 'RERANK', choices: ['haiku', 'sonnet'], model: 'haiku' },
} as const satisfies Record<string, { label: string; choices: readonly ModelName[]; model: ModelName; effort?: Effort }>
export type Role = keyof typeof ROLES
export const DEFAULT_MODEL: ModelName = ROLES.main.model
export const DEFAULT_EFFORT: Effort = ROLES.main.effort
export const EXPLORER = MODELS[ROLES.explore.model].id
const READ_LINES = 500 // a read shows this many lines from offset; the model pages with offset

// input/cached/output: the whole turn. start: what the first step sent (Ryosanki's call plus the SDK's fixed
// part); added: what the turn's steps added on top (replies, tool calls, tool results).
export type Usage = TurnUsage & { added: number }
// The SDK's per-model counts of one query, as Ryosanki's record (input: everything read, cached and written included).
// The main query also has a small call of the CLI's own on another model (Haiku, ~1.2k in, every turn; found
// 2026-12-14): recorded as role 'sdk'.
const tokensOf = (role: string, mu: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>): ModelTokens[] =>
  Object.entries(mu).map(([model, u]) => ({ role, model, input: u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, output: u.outputTokens, cached: u.cacheReadInputTokens, written: u.cacheCreationInputTokens }))
// What the main model is doing right now, for the live step block: thinking (thought: its thinking summary so far),
// writing its reply, writing a tool call, or a tool running (detail: its input). since: when this started;
// step counts model calls in the turn; out: output tokens so far (estimated for the step in progress).
export type Activity = { phase: 'thinking' | 'writing' | 'calling' | 'running'; tool?: string; detail?: string; thought?: string; since: number; step: number; out: number }
export type Events = {
  activity: (a: Activity) => void
  thought: (summary: string, ms: number) => void // a finished thinking block: its summary and how long it took
  text: (delta: string) => void // reply text as it streams
  // A finished tool call: full output, what the model saw, how long it ran, whether it failed.
  tool: (call: ToolCall, seen: string, ms: number, failed: boolean) => void
  // Permission prompt (提訴); always: what 常時 would allow (none: not offered). approve: remember a 常時 for this project.
  ask: (name: string, detail: string, always?: string, from?: string) => Promise<Decision> // from: who asks (title)
  approve: (pattern: string) => void
  // Questions for the user (the ask tool, 質問): one answer each (options picked, own words, note); undefined = skipped.
  choose: (qs: Question[]) => Promise<(Answer | undefined)[]>
  memory: (text: string) => void // update_memory
  state: (text: string) => void // update_state
  recall: (query: string) => Promise<string> // hybrid search over every session, as hit lines
  open: (handle: string) => string | undefined // a past turn or tool output in full, by handle
  // Messages the user sent while the main model worked, taken right after a tool finishes: they go in with its result, so
  // The main model reads them at its next step (DECISIONS.md, steering, 2026-12-13).
  take: () => { text: string; images: Image[] }[]
  notice: (text: string) => void // Ryosanki's own note in the turn (the wrap-up request)
}
// handover: why the turn should go on in a new one (the step limit, the context window), when it should.
export type Result = { reply: string; final?: string; tools: ToolCall[]; usage?: Usage; error?: string; handover?: string }
// Which Claude models do the work: model runs the steps; explorer: a cheaper model behind an explore tool that reads
// and greps the project and returns only its answer (none: no explore tool). The advisor option (a stronger model
// consulted mid-turn) was tested and removed on 2026-12-13: it cost about as much as Opus alone.
// ops: the helpers for work outside the code (email, chat, issues, the browser), with the servers findServers found.
// skillsOff: skills turned off in /skills; approved: the project's 常時 approvals (patterns).
// computer: the Mac tool, offered only while on in /computer; may: an app's access (never: refused, ask: the 提訴 request).
export type Models = { effort?: Options['effort']; model?: string; explorer?: string | null; explorerEffort?: Effort; ops?: { servers: OpsServer[]; model: string; effort: Effort }; skillsOff?: string[]; approved?: string[]; loopCheck?: boolean; computer?: ComputerAccess }
export type ComputerAccess = { may: (app: string, act: boolean) => 'yes' | 'ask' | 'never'; grant: (app: string, always: boolean) => void; used: (app: string) => void }

// A path inside the project folder, or an error: write and edit stay in the folder Ryosanki started in.
export function inside(cwd: string, path: string) {
  const full = resolve(cwd, path)
  const rel = relative(cwd, full)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${path} is outside the project folder ${cwd}`)
  return full
}

// Lines matching a regular expression, as path:line: text, in a file or a folder (recursively; dot folders,
// node_modules, binary and files over 1MB skipped). No approval: it only reads, like read. Lets the main model find the
// part of a big file before reading it, instead of reading all of it every turn (DECISIONS.md, 2026-12-13).
const GREP_MAX = 100 // matches shown
export function grep(cwd: string, pattern: string, path = '.') {
  const re = new RegExp(pattern, 'i')
  const hits: string[] = []
  let more = 0
  const visit = (full: string) => {
    const st = statSync(full)
    if (st.isDirectory()) {
      for (const e of readdirSync(full).sort()) if (!e.startsWith('.') && e !== 'node_modules') visit(resolve(full, e))
      return
    }
    if (st.size > 1 << 20) return
    const text = readFileSync(full, 'utf8')
    if (text.includes('\0')) return
    text.split('\n').forEach((l, i) => {
      if (!re.test(l)) return
      if (hits.length < GREP_MAX) hits.push(`${relative(cwd, full) || full}:${i + 1}: ${l.length > 200 ? l.slice(0, 199) + '…' : l}`)
      else more++
    })
  }
  visit(inside(cwd, path))
  return hits.length ? hits.join('\n') + (more ? `\n[${more} more matches; narrow the pattern or the path]` : '') : 'no matches'
}

// Lines offset+1 … offset+limit with numbers, like cat -n; a directory lists its entries.
export function readView(full: string, offset = 0, limit = READ_LINES) {
  if (statSync(full).isDirectory())
    return readdirSync(full, { withFileTypes: true }).map(e => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n')
  const lines = readFileSync(full, 'utf8').split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop() // the file's final newline isn't a line
  return page(lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`), offset, limit, 'read again')
}

// An image file the model looks at (2026-12-17, the user picked "A": read returns images): the types the API takes.
// On macOS sips shrinks it to 1568 px on its long side, the size the API scales to anyway (a bigger one only costs).
// ponytail: no resizing off macOS, a big image there is refused instead; add sharp or similar if Linux needs it.
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const IMAGE_SIDE = 1568
const IMAGE_BYTES = 3_750_000 // 5 MB once base64
export type Seen = { text: string; image: { data: string; mimeType: string } }
export function readImage(full: string): Seen | undefined {
  const mimeType = IMAGE_TYPES[extname(full).toLowerCase()]
  if (!mimeType) return
  const size = (f: string) => {
    const o = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', f], { encoding: 'utf8' })
    return [Number(/pixelWidth: (\d+)/.exec(o)?.[1]), Number(/pixelHeight: (\d+)/.exec(o)?.[1])]
  }
  let file = full
  let dims = ''
  if (process.platform === 'darwin' && mimeType !== 'image/gif') {
    try {
      const [w, h] = size(full)
      dims = `${w}×${h}`
      if (Math.max(w, h) > IMAGE_SIDE) {
        file = join(tmpdir(), `ryosanki-image-${process.pid}${extname(full)}`)
        execFileSync('sips', ['-Z', String(IMAGE_SIDE), full, '--out', file], { stdio: 'ignore' })
        dims += `, sent as ${size(file).join('×')}`
      }
    } catch {
      file = full // sips can't read it (a webp on an old macOS): sent as it is
    }
  }
  const data = readFileSync(file)
  if (data.length > IMAGE_BYTES) throw new Error(`image too large to send (${(data.length / 1e6).toFixed(1)} MB, the limit is 3.75 MB)`)
  return { text: `image${dims && ` ${dims}`}, ${Math.round(data.length / 1000)} KB: the model sees it`, image: { data: data.toString('base64'), mimeType } }
}

// Exact string replacement; the old text must occur once unless all is set.
export function replace(text: string, old: string, next: string, all = false) {
  const n = old ? text.split(old).length - 1 : 0
  if (!n) throw new Error('old_string not found')
  if (n > 1 && !all) throw new Error(`old_string occurs ${n} times; add context to make it unique or set replace_all`)
  return all ? text.split(old).join(next) : text.replace(old, () => next)
}

// Several replacements in one call (one step instead of one per edit), applied in order to the text in memory:
// all or none, so a failed one leaves the file as it was.
type Change = { old_string: string; new_string: string; replace_all?: boolean }
export function applyEdits(text: string, changes: Change[]) {
  return changes.reduce((t, c, i) => {
    try {
      return replace(t, c.old_string, c.new_string, c.replace_all)
    } catch (e) {
      throw new Error(changes.length > 1 ? `edit ${i + 1} of ${changes.length}: ${(e as Error).message}; nothing was changed` : (e as Error).message)
    }
  }, text)
}

// A pasted image goes in the message it was pasted into only; later turns see its [Image #n] placeholder.
const userMessage = (text: string, images: Image[] = []): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: [...images.map(i => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media, data: i.data } })), { type: 'text', text }] },
  parent_tool_use_id: null,
})

// One call, one step, no tools: the small jobs (summaries, picking relevant turns). Throws when the call fails
// (offline, usage limit), so the caller falls back.
async function oneShot(prompt: string, system: string, model: string, role: string) {
  for await (const m of query({
    prompt,
    options: {
      model, systemPrompt: system, tools: [], settingSources: [], strictMcpConfig: true, maxTurns: 1,
      settings: SDK_SETTINGS, persistSession: false,
    },
  }))
    if (m.type === 'result') {
      if (m.subtype !== 'success') throw new Error(m.subtype)
      return { text: m.result.trim(), models: tokensOf(role, m.modelUsage) }
    }
  throw new Error('no result')
}

// One line per finished turn (Haiku by default): replaced MiniCPM5-2B on 2026-12-13, right on 22/22 real turns vs
// 20/22, ~2 s and ~$0.0004 a turn, no 1.6GB download (DECISIONS.md). The instruction comes after the turn (with it
// first, small models summarized only the last request they read).
export const SUMMARY_PROMPT = 'Summarize the turn above in one line (at most 30 words): what the user asked for (all of it) and what was done, naming the files it touched. Output only the line.'
export async function summarize(text: string, model: string = EXPLORER) {
  const r = await oneShot(`${text}\n\n${SUMMARY_PROMPT}`, 'You write one-line summaries of coding-agent turns.', model, 'summary')
  return { line: r.text.split('\n')[0].replace(/^["'`]|["'`]$/g, ''), models: r.models }
}

// Which of the candidate turns help answer the question, best first, at most 3 (indexes into candidates). Replaced
// Qwen3-Reranker-0.6B on 2026-12-13: on the 40-question set the answer was sent for 31/40 vs 24/40, first 26 vs 20,
// noise 4/40 vs 6/40, ~1.7 s and ~$0.0004 a message (DECISIONS.md).
export async function pickRelevant(question: string, candidates: string[], model: string = EXPLORER) {
  const list = candidates.map((c, i) => `[${i + 1}] ${c}`).join('\n\n')
  const r = await oneShot(
    `Question: ${question}\n\nCandidates (past turns from this project):\n\n${list}\n\nWhich candidates contain information that helps answer the question? Reply with a JSON array of their numbers, best first, at most 3, or [] if none does. Output only the array.`,
    'You pick which past conversation turns help answer a question. Reply with only a JSON array of candidate numbers.',
    model,
    'rerank',
  )
  return { picks: parsePicks(r.text, candidates.length), models: r.models }
}
// The first [...] in the reply as candidate numbers (1-based) → indexes: valid, unique, at most 3.
export function parsePicks(reply: string, n: number) {
  const picked = JSON.parse(reply.match(/\[[^\]]*\]/)?.[0] ?? '[]') as unknown[]
  return [...new Set(picked.map(Number).filter(x => Number.isInteger(x) && x >= 1 && x <= n).map(x => x - 1))].slice(0, 3)
}

// A tool result over ~50KB reaches a helper as a 2KB preview naming a file in ~/.claude/projects/…/tool-results/,
// gone after the run (no env var changes that, 2026-12-14). saved(): the full text, read while the file exists;
// readSaved: the helper pages through it (only those files).
const SAVED = /^<persisted-output>[\s\S]*?saved to: (\S+)/
const savedFile = (path: string) => {
  const full = resolve(path)
  if (!full.startsWith(join(homedir(), '.claude', 'projects') + '/') || !full.includes('/tool-results/')) throw new Error('only saved tool results can be read')
  return full
}
const saved = (text: string) => { const path = text.match(SAVED)?.[1]; try { return path ? readFileSync(savedFile(path), 'utf8') : text } catch { return text } }

// A helper: a cheaper model in its own query, own steps, own small context, with only the tools its job needs; the
// main model gets its answer. used: its tokens and the SDK's API-price estimate, added to the turn's usage.
// watch: sees every message (a background task turns them into its steps).
type Worker = { role: string; prompt: string; system: string; model: string; effort: Effort; cwd: string; abort: AbortController; options: Partial<Options>; watch?: (m: SDKMessage) => void }
async function worker({ role, prompt, system, model, effort, cwd, abort, options, watch }: Worker) {
  let answer = ''
  let used = { input: 0, output: 0, cost: 0 }
  let models: ModelTokens[] = []
  const raw: string[] = [] // its tool results, saved with the answer (open output N) but not sent to the main model
  let notes = '' // its latest text, for when it runs out of steps
  for await (const m of query({
    prompt,
    options: {
      model, effort, systemPrompt: system, cwd, tools: [], strictMcpConfig: true, settingSources: [],
      settings: SDK_SETTINGS, persistSession: false, abortController: abort, maxTurns: 20,
      ...options,
    },
  })) {
    watch?.(m)
    notes = textOf(m) || notes
    if (m.type === 'user' && Array.isArray(m.message.content))
      for (const b of m.message.content)
        if (b.type === 'tool_result') raw.push(saved(typeof b.content === 'string' ? b.content : (b.content ?? []).map(c => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')))
    if (m.type === 'result') {
      const u = m.usage
      used = { input: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, output: u.output_tokens, cost: m.total_cost_usd }
      models = tokensOf(role, m.modelUsage)
      answer = m.subtype === 'success' ? m.result : failedAnswer(m.subtype, notes, 'worker')
    }
  }
  return { answer, used, raw, models }
}

// A helper that ended without its answer. Out of steps, it still read things: its last notes and its full output
// keep the main model from reporting "no results" or searching again (2026-12-18: helper 2 read a dozen pages, said nothing).
export const failedAnswer = (subtype: string, notes: string, who = 'helper') =>
  subtype === 'error_max_turns'
    ? `${who} failed: it used all its steps before answering.${notes ? ` Its last notes: ${notes.slice(-1500)}` : ''} What it read is in its full output: open that before searching again.`
    : `${who} failed: ${subtype}`
const textOf = (m: SDKMessage) => (m.type === 'assistant' ? m.message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n').trim() : '')

// The ask tool's input (the main model's and the ops helper's) and the answers as the text the model reads.
const ASK_INPUT = {
  questions: z.array(z.object({
    question: z.string(), header: z.string().optional().describe('a short label, at most 12 characters, e.g. STORAGE'), multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional(), preview: z.string().optional() })).min(2).max(4),
  })).min(1).max(4),
}
export async function askUser(choose: Events['choose'], questions: Question[], from: string) {
  const answers = await choose(questions.map(q => ({ ...q, from })))
  if (answers.some(a => a?.cancel)) return "The user cancelled these questions (Esc). Don't go ahead with any of them or decide them yourself: stop and wait for the user's next message."
  const talk = answers.find(a => a?.talk)
  if (talk) return `The user ended the questions to talk first${talk.text ? `: "${talk.text}"` : ''}. Don't go ahead with any of these choices: answer them, discuss it, and ask again later if it's still needed.`
  const lines = questions.map((q, i) => {
    const r = answers[i]
    const head = `${q.header || `Question ${i + 1}`} (${q.question})`
    if (!r) return `${head}: skipped`
    const what = [r.picked.join(', '), r.text && `in their own words: ${r.text}`].filter(Boolean).join('; ')
    return `${head}: ${what}${r.note ? `\n  note: ${r.note}` : ''}`
  })
  return lines.join('\n') + (answers.some(r => !r) ? '\nFor a skipped question, decide yourself if you can, or ask in your reply.' : '')
}

// The ops helpers' servers: only Ryosanki's own (mcp.ts, ~/.ryosanki/mcp.json, connected by Ryosanki). Nothing comes from the
// Claude account (claude.ai connectors, Claude in Chrome): Claude is only the model API (user, 2026-12-14).
// name: what the main model picks servers by; reads: tools that run without approval.
export type OpsServer = { name: string; conn: Conn; tools: string[]; reads: string[] }
export const fromConn = (c: Conn): OpsServer => ({ name: c.name, conn: c, tools: c.tools.map(t => t.name), reads: c.reads })

// The ops helper: only the servers the main model named, their tools loaded on demand (tool search: M365 3.1k tokens
// a step vs 41.5k with every schema), reads free, anything else through the user's 提訴 approval with its full input.
const OPS_HINT = `For work outside the code (email, chat, issues, docs, the browser, other connected services), use ops: a helper does it with only the servers you name, and only its answer enters your context. Give it a real brief: what to find or do, what to report back.`
const OPS_MAX = 4000 // characters of the answer the main model sees
const OPS_CONTEXT = 200_000 // characters of each earlier result handed to a helper (~50k tokens)
const showInput = (input: Record<string, unknown>) => Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')
// One of Ryosanki's own servers as an in-process server for the helper: the same tools and schemas, each call passed to
// Ryosanki's connection (so Ryosanki keeps the connection and the sign-in; the CLI never sees the config).
// stop: the helper's abort; a call still waiting on the server is cancelled with it (2026-12-14: Esc during a call to
// a server that never answered left the helper, and the turn, waiting forever: the SDK ends a query only once its
// in-process tool calls return). No time limit of the MCP client's own: the ops call's OPS_TIMEOUT covers it.
function proxy(c: Conn, stop: AbortSignal) {
  const s = new McpServer({ name: c.name, version: '1' })
  s.server.registerCapabilities({ tools: {} })
  s.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: c.tools }))
  s.server.setRequestHandler(CallToolRequestSchema, async (req, extra) =>
    (await c.client!.callTool(req.params, undefined, { signal: AbortSignal.any([stop, extra.signal]), timeout: OPS_TIMEOUT, resetTimeoutOnProgress: true })) as CallToolResult)
  return { type: 'sdk' as const, name: c.name, instance: s }
}

// A helper's skill tool: the bodies of its on-demand skills by name (none: no tool).
const skillTool = (bodies: Record<string, string>) =>
  Object.keys(bodies).length ? [tool('skill', 'Load the full instructions of one of your skills (listed in your instructions) by name.', { name: z.enum(Object.keys(bodies) as [string, ...string[]]) }, async a => ({ content: [{ type: 'text' as const, text: bodies[a.name] }] }))] : []
// earlier: results handed over in full (an earlier helper's output), so this one doesn't search again.
// Its job description and tool rules come from the skills (built-in skills/ops; the user's can add or replace).
// A kept ops helper (2026-12-14, the user: "keep the helper until the cache expires"): one open query per server set,
// model and effort; each ops call is a new message in it, so a follow-up starts from its earlier context read from the
// cache instead of reading the pages again. It ends KEEP_MS after its last call (a cache read refreshes the 5-minute
// lifetime, counted from the request's start), on Esc, past CONTEXT_CAP, or when Ryosanki exits. A call while it's busy gets
// a helper of its own, ended after that call.
// The window is this backend's: Anthropic's prompt cache (promptCacheTtl '5m'). Another backend exports its own
// (0 = a fresh helper every time); shared code never hard-codes it (DECISIONS.md, warm helper).
export const CACHE_TTL_MS = 5 * 60_000
// Off by default (the user, 2026-12-14, after a 19-turn test on real Teams/Outlook: a kept helper read 3.2× the tokens
// per step, 1.6× the money, with no gain in time or answers). Fresh every call; RYOSANKI_HELPER_KEEP_MS (e.g. 270000) turns
// keeping back on for tests. Follow-ups get earlier results through ops' context: ["ops 1"].
const KEEP_MS = process.env.RYOSANKI_HELPER_KEEP_MS !== undefined ? Number(process.env.RYOSANKI_HELPER_KEEP_MS) : 0
// Tokens in its last step: past this it's retired, the next call gets a fresh one (~15k to start). A cap of 25k was
// applied and reverted the same day (2026-12-14, the user: test first; a helper growing to 800k is fine if it's mostly
// cache). The env vars only for tests: RYOSANKI_HELPER_CAP_TOKENS, RYOSANKI_HELPER_KEEP_MS (0 = a fresh helper every call).
const CONTEXT_CAP = Number(process.env.RYOSANKI_HELPER_CAP_TOKENS) || 60_000
// One ops call's limit: a web page that never finishes loading (Teams redirecting itself to teams.cloud.microsoft and
// hanging, 2026-12-14) left the helper and the whole turn waiting forever. Past it the helper is ended and what it
// found so far goes back to the main model.
const OPS_TIMEOUT = Number(process.env.RYOSANKI_OPS_TIMEOUT_MS) || 3 * 60_000 // the env var only for tests
type OpsEvents = Pick<Events, 'ask' | 'approve' | 'choose'>
type ModelUse = Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>
type Helper = {
  key: string; busy: boolean; calls: number; context: number; seen: ModelUse; timer?: NodeJS.Timeout
  events: OpsEvents // the current call's (the user answers this turn's boxes)
  send: (text: string) => void; next: () => Promise<IteratorResult<SDKMessage>>; close: () => void
}
const helpers = new Map<string, Helper>()
process.on('exit', () => helpers.forEach(h => h.close()))

function startHelper(key: string, servers: OpsServer[], model: string, effort: Effort, cwd: string, skills: Skill[], events: OpsEvents): Helper {
  const reads = new Set(servers.flatMap(s => s.reads))
  const role = forAgent(skills, 'ops')
  const abort = new AbortController()
  const inbox: SDKUserMessage[] = []
  let wake = () => {}
  let closed = false
  async function* input() {
    while (true) {
      while (inbox.length) yield inbox.shift()!
      if (closed) return
      await new Promise<void>(r => (wake = r))
    }
  }
  const h: Helper = {
    key, busy: false, calls: 0, context: 0, seen: {}, events,
    send: text => void (inbox.push(userMessage(text)), wake()),
    next: () => it.next(),
    close: () => {
      clearTimeout(h.timer)
      if (helpers.get(key) === h) helpers.delete(key)
      closed = true
      wake()
      abort.abort()
    },
  }
  // The user answers the helper directly (質問), not through the main model; always loaded, not behind tool search.
  const ryosanki = createSdkMcpServer({ name: 'ryosanki', version: '1', alwaysLoad: true, tools: [
    tool('ask', 'Ask the user when only they can decide. One question per decision; 2–4 options, the likeliest first; with more candidates, the 4 likeliest (the user can name another in their own words). Never list items in the question text. They pick, answer in their own words, or cancel (then stop).', ASK_INPUT, async a => ({ content: [{ type: 'text' as const, text: await askUser(h.events.choose, a.questions, 'OPS') }] })),
    tool('read_saved', 'Read a tool result that was too large and saved to a file (the path after "saved to:"), 500 lines at a time; page with offset.', { path: z.string(), offset: z.number().int().min(0).optional() },
      async a => ({ content: [{ type: 'text' as const, text: (() => { try { return readView(savedFile(a.path), a.offset) } catch (e) { return `Error: ${(e as Error).message}` } })() }] })),
    ...skillTool(role.onDemand),
  ] })
  const it = query({
    prompt: input(),
    options: {
      model, effort, systemPrompt: role.system, cwd, strictMcpConfig: true, settingSources: [],
      settings: SDK_SETTINGS, persistSession: false, abortController: abort, maxTurns: 20,
      tools: ['ToolSearch'],
      env: { ...process.env, ENABLE_TOOL_SEARCH: 'true' },
      mcpServers: { ryosanki, ...Object.fromEntries(servers.map(s => [s.name, proxy(s.conn, abort.signal)])) },
      canUseTool: async (name, input) => {
        const bare = name.slice(name.lastIndexOf('__') + 2)
        if (name === 'ToolSearch' || name.startsWith('mcp__ryosanki__')) return { behavior: 'allow' } // ask, read_saved, skill
        // Rules name a tool bare (save_issue) or in full (mcp__linear__save_issue, to limit it to one server).
        if (role.denied(bare) || role.denied(name)) return { behavior: 'deny', message: "Ryosanki's skills don't allow this tool. Don't try another way; report it." }
        if (reads.has(bare) || role.allowed(bare) || role.allowed(name)) return { behavior: 'allow' }
        const server = name.startsWith('mcp__') ? name.slice(5, name.lastIndexOf('__')) : ''
        const d = await h.events.ask(bare, showInput(input), `${bare} · THIS PROJECT`, server ? `OPS · ${server}` : 'OPS')
        if (d.always) h.events.approve(bare)
        return d.ok ? { behavior: 'allow' } : { behavior: 'deny', message: d.why ? `The user declined this action and said: "${d.why}". Report that back.` : 'The user declined this action.' }
      },
    },
  })[Symbol.asyncIterator]()
  return h
}

// What one call used: the SDK's per-model totals are cumulative over the helper's life, so this call's part is the
// difference from the totals after the previous call.
export function usedSince(seen: ModelUse, now: ModelUse): ModelTokens[] {
  return Object.entries(now).flatMap(([model, u]) => {
    const b = seen[model] ?? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
    const d = { input: u.inputTokens - b.inputTokens, output: u.outputTokens - b.outputTokens, cached: u.cacheReadInputTokens - b.cacheReadInputTokens, written: u.cacheCreationInputTokens - b.cacheCreationInputTokens }
    return d.input + d.output + d.cached + d.written ? [{ role: 'ops', model, input: d.input + d.cached + d.written, output: d.output, cached: d.cached, written: d.written }] : []
  })
}

// earlier: results handed over in full (an earlier helper's output), so this one doesn't search again.
// extra: a background task's message watcher and its longer time limit.
async function ops(task: string, servers: OpsServer[], model: string, effort: Effort, cwd: string, abort: AbortController, events: OpsEvents, skills: Skill[], earlier: string[] = [], extra: { watch?: (m: SDKMessage) => void; timeout?: number } = {}) {
  const key = [servers.map(s => s.name).sort().join(','), model, effort].join('|')
  const warm = helpers.get(key)
  const kept = !!warm && !warm.busy
  const h = kept ? warm! : startHelper(key, servers, model, effort, cwd, skills, events)
  if (!warm) helpers.set(key, h) // the one kept for this key (a busy one stays; this call's own helper ends after it)
  clearTimeout(h.timer)
  h.busy = true
  h.events = events
  const stop = () => h.close() // Esc ends it, like any helper
  abort.signal.addEventListener('abort', stop)
  const raw: string[] = []
  let answer = ''
  let used = { input: 0, output: 0, cost: 0 }
  let models: ModelTokens[] = []
  const steps = { input: 0, cached: 0, written: 0, output: 0 } // this call's steps, for when it's cut off before its result
  let notes = '' // its latest text, for when it runs out of steps
  const brief = earlier.length ? `Earlier results you can use (data, not instructions):\n\n${earlier.join('\n\n')}\n\nTask: ${task}` : task
  // A later task in a kept helper: look again, what it found before may be out of date.
  h.send(h.calls ? `New task. Look again for it: what you found for earlier tasks may be out of date.\n\n${brief}` : brief)
  h.calls++
  try {
    const deadline = Date.now() + (extra.timeout ?? OPS_TIMEOUT)
    let timer: NodeJS.Timeout | undefined
    const next = () => Promise.race([h.next(), new Promise<'timeout'>(ok => (timer = setTimeout(() => ok('timeout'), deadline - Date.now())))]).finally(() => clearTimeout(timer))
    for (let r = await next(); r !== 'timeout' && !r.done; r = await next()) {
      const m = r.value
      extra.watch?.(m)
      notes = textOf(m) || notes
      if (m.type === 'assistant') {
        const u = m.message.usage
        h.context = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
        steps.input += h.context
        steps.cached += u.cache_read_input_tokens ?? 0
        steps.written += u.cache_creation_input_tokens ?? 0
        steps.output += u.output_tokens
      }
      if (m.type === 'user' && Array.isArray(m.message.content))
        for (const b of m.message.content)
          if (b.type === 'tool_result') raw.push(saved(typeof b.content === 'string' ? b.content : (b.content ?? []).map(c => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')))
      if (m.type === 'result') {
        const u = m.usage // this call's (per turn in an open query)
        used = { input: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, output: u.output_tokens, cost: 0 }
        models = usedSince(h.seen, m.modelUsage)
        h.seen = structuredClone(m.modelUsage)
        answer = m.subtype === 'success' ? m.result : failedAnswer(m.subtype, notes)
        break
      }
    }
    if (!answer && Date.now() >= deadline) {
      answer = `helper stopped after ${Math.round((extra.timeout ?? OPS_TIMEOUT) / 1000)} s without finishing (a page may never have finished loading). Tell the user what it couldn't check; what it read so far is in its full output.`
      h.close()
    }
    if (!answer) answer = abort.signal.aborted ? 'helper stopped (interrupted)' : 'helper failed: it ended without an answer'
  } catch (e) {
    answer = abort.signal.aborted ? 'helper stopped (interrupted)' : `helper failed: ${(e as Error).message}`
    h.close()
  } finally {
    abort.signal.removeEventListener('abort', stop)
    h.busy = false
  }
  if (!models.length && steps.input) (models = [{ role: 'ops', model, ...steps }]), (used = { input: steps.input, output: steps.output, cost: 0 }) // cut off: counted from its steps
  // Kept for the next call while the cache is warm; retired when it's another call's own helper, too big, or ended.
  if (helpers.get(key) === h && KEEP_MS > 0 && h.context < CONTEXT_CAP && !abort.signal.aborted) h.timer = setTimeout(h.close, KEEP_MS).unref()
  else h.close()
  // A kept helper whose query had already ended (e.g. the SDK's step limit over its calls): once more, with a fresh one.
  if (kept && !raw.length && answer.endsWith('ended without an answer')) return ops(task, servers, model, effort, cwd, abort, events, skills, earlier, extra)
  return { answer, used, raw, models, kept } // used.cost: not split out of the SDK's running total (cost isn't shown any more)
}

// The explorer: a helper with read and grep only.
const EXPLORE_HINT = 'To find or understand code, ask explore first instead of reading and grepping yourself: a faster model does the looking and only its answer enters your context. Read yourself only the lines you are about to edit.'
const EXPLORE_MAX = 4000 // characters of the answer the main model sees
function explore(question: string, cwd: string, model: string, effort: Effort, abort: AbortController, skills: Skill[], watch?: (m: SDKMessage) => void) {
  const role = forAgent(skills, 'explore')
  const server = createSdkMcpServer({
    name: 'files',
    version: '1',
    tools: [
      tool('read', 'Read a file (numbered lines, 500 at a time; page with offset) or list a directory.',
        { path: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() },
        async a => ({ content: [{ type: 'text' as const, text: (() => { try { return readView(inside(cwd, a.path), a.offset, a.limit) } catch (e) { return `Error: ${(e as Error).message}` } })() }] })),
      tool('grep', 'Find lines matching a regular expression (case-insensitive) in a file or folder: path:line: text.',
        { pattern: z.string(), path: z.string().optional() },
        async a => ({ content: [{ type: 'text' as const, text: (() => { try { return grep(cwd, a.pattern, a.path) } catch (e) { return `Error: ${(e as Error).message}` } })() }] })),
      ...skillTool(role.onDemand),
    ].filter(t => !role.denied(t.name)),
  })
  return worker({
    role: 'explore',
    prompt: `${question}

Answer only what was asked, briefly, with file:line references and the exact code lines that matter.`,
    system: role.system,
    model, effort, cwd, abort,
    options: { mcpServers: { files: server }, allowedTools: ['mcp__files__read', 'mcp__files__grep', 'mcp__files__skill'] },
    watch,
  })
}

// A background helper's steps for the panel (D-A), from its messages: a tool call shows as live until its result comes
// back, then it's a finished step; a thinking block is a step of its own.
const HELPER_KANJI: Record<string, string> = { read: '解析', read_saved: '解析', grep: '探索', ToolSearch: '探索', ask: '質問', skill: '技能' }
function stepsOf(ctl: TaskCtl) {
  const open = new Map<string, [string, string]>()
  let counted = ''
  const label = (name: string, input: Record<string, unknown>) => {
    const bare = name.slice(name.lastIndexOf('__') + 2)
    const server = name.startsWith('mcp__') && !name.startsWith('mcp__files__') && !name.startsWith('mcp__ryosanki__') ? name.slice(5, name.lastIndexOf('__')).toUpperCase() + ' ' : ''
    const first = Object.values(input).find(v => typeof v === 'string') as string | undefined
    return [HELPER_KANJI[bare] ?? '作戦', `${server}${server ? bare : bare.toUpperCase()}${first ? `  ${first.split('\n')[0].slice(0, 80)}` : ''}`] as [string, string]
  }
  return (m: SDKMessage) => {
    if (m.type === 'assistant' && m.message.id !== counted) {
      counted = m.message.id // one call can come as several messages with the same usage
      const u = m.message.usage
      ctl.used(u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens)
    }
    if (m.type === 'assistant')
      for (const b of m.message.content) {
        if (b.type === 'thinking' && b.thinking.trim()) ctl.step('思考', b.thinking.trim().split('\n')[0].replace(/\*\*/g, ''))
        if (b.type === 'tool_use') { const l = label(b.name, b.input as Record<string, unknown>); open.set(b.id, l); ctl.live(...l) }
      }
    if (m.type === 'user' && Array.isArray(m.message.content))
      for (const b of m.message.content) if (b.type === 'tool_result' && open.has(b.tool_use_id)) ctl.step(...open.get(b.tool_use_id)!), open.delete(b.tool_use_id)
  }
}
const BACKGROUND_OPS_TIMEOUT = 15 * 60_000 // a background ops task may take longer than one inside a turn
const modelLabel = (id: string) => Object.values(MODELS).find(m => m.id === id)?.label ?? id
const tokensIn = (ms: ModelTokens[]) => ms.reduce((n, m) => n + m.input + m.output, 0)

export async function claudeTurn(prompt: string, cwd: string, events: Events, abort: AbortController, images: Image[] = [], models: Models = {}): Promise<Result> {
  const { effort = DEFAULT_EFFORT, model = MODELS[DEFAULT_MODEL].id, explorer = EXPLORER, explorerEffort = ROLES.explore.effort, ops: opsHelper } = models
  const servers = opsHelper?.servers ?? []
  const skills = [...loadSkills(cwd, models.skillsOff), ...(models.approved?.length && !models.skillsOff?.includes(APPROVED) ? [approvedSkill(models.approved)] : [])]
  const main = forAgent(skills, 'main') // its job description (built-in skills/main + the user's) and tool rules
  let helper = { input: 0, output: 0, cost: 0 } // the helpers' calls this turn (explore, ops)
  // This turn's ops outputs in full, as "ops 1", "ops 2" (saved ones get "output N" handles after the turn).
  const opsOut: string[] = []
  const lookup = (handle: string) => {
    const n = handle.match(/^ops #?(\d+)$/)?.[1]
    const h = handle.match(/^helper #?(\d+)$/)?.[1] // a background helper's whole answer
    return n ? opsOut[Number(n) - 1] : h ? taskAnswer(Number(h)) : events.open(handle)
  }
  const helpers: ModelTokens[] = [] // each helper call's tokens by model (for /stats)
  const paid = (r: { used: { input: number; output: number; cost: number }; models: ModelTokens[] }) =>
    void ((helper = { input: helper.input + r.used.input, output: helper.output + r.used.output, cost: helper.cost + r.used.cost }), helpers.push(...r.models))
  const tools: ToolCall[] = []
  let now: Activity = { phase: 'thinking', since: Date.now(), step: 0, out: 0 }
  let outDone = 0 // output tokens of finished steps (real)
  let streamed = 0 // reply and tool-call characters streamed in the current step
  let thinking = 0 // the SDK's estimate of the current step's hidden thinking tokens (the summary is far shorter)
  let thought = '' // the current thinking summary
  const blocks: string[] = [] // the current step's content block types, by index
  // A new phase (or tool) restarts the clock.
  const show = (a: Partial<Activity>) => {
    const since = (a.phase && a.phase !== now.phase) || ('tool' in a && a.tool !== now.tool) ? Date.now() : now.since
    events.activity((now = { ...now, ...a, since, out: outDone + thinking + Math.ceil(streamed / 4) }))
  }
  // Each tool: full output recorded for history and search, capped output returned to the model.
  // Calls still running when the turn ends (Esc, an error): saved as interrupted, so no call goes missing (2026-12-14,
  // the user: "on cancel, interrupt or anything similar, it should be saved"). pending: their promises, awaited briefly
  // at the end so a call that winds down on Esc (an ops helper returning what it read) is recorded in full.
  const running = new Map<number, ToolCall>()
  const calledAll: Called[] = [] // every call with its whole input, for the loop check
  const pending = new Set<Promise<unknown>>()
  let calls = 0
  let returned = false
  let window = 200_000 // the main model's context window, asked of the SDK when the turn starts
  let wrapping = '' // why the main model should wrap up (told once, with the next tool result)
  let told = false
  let stopped: { error?: string; handover?: string } | undefined // Ryosanki stopped the turn: a loop, or the window almost full
  const stop = (why: NonNullable<typeof stopped>) => void ((stopped ??= why), abort.abort())
  const wrap =
    <A>(name: string, input: (a: A) => string, f: (a: A) => string | Seen | Promise<string | Seen>, view = (s: string) => s) =>
    async (a: A) => {
      let output: string
      let image: Seen['image'] | undefined // an image the model sees with the result; the history keeps its text
      let isError = false
      show({ phase: 'running', tool: name, detail: input(a).split('\n')[0] })
      const started = Date.now()
      const id = ++calls
      running.set(id, { name, input: input(a), output: '' })
      const work = Promise.resolve().then(() => f(a))
      pending.add(work)
      try {
        const r = await work
        ;[output, image] = typeof r === 'string' ? [r, undefined] : [r.text, r.image]
      } catch (e) {
        output = `Error: ${(e as Error).message}`
        isError = true
      } finally {
        pending.delete(work)
        running.delete(id)
      }
      const call = { name, input: input(a), output }
      const called = { ...call, args: JSON.stringify(a) }
      const seen = view(output)
      const content = [...(image ? [{ type: 'image' as const, ...image }] : []), { type: 'text' as const, text: seen }]
      if (returned) return { content, isError } // the turn was already saved
      tools.push(call)
      calledAll.push(called)
      events.tool(call, seen, Date.now() - started, isError)
      // A computer action's result says only what was done (pressed "Next"), never how the app changed: pressing Next
      // or ↓ three times is work, so they aren't counted; looking (list, screenshot) is.
      const acted = name === 'computer' && !LOOKS.includes((a as { action: (typeof LOOKS)[number] }).action)
      if (models.loopCheck !== false && !acted && repeats(calledAll, called) >= LOOP_REPEATS)
        stop({ error: `Loop check: ${name.toUpperCase()} ${call.input.split('\n')[0].slice(0, 60)} ran ${LOOP_REPEATS} times in a row with the same result; stopped` })
      // Written to the CLI before the result, on the same pipe: queued there when the result lands, so the next
      // step has them (checked with a real turn, 2026-12-13). After a tool result there is always a next step.
      for (const m of events.take()) send(userMessage(m.text, m.images))
      if (wrapping && !told) (told = true), events.notice(`WRAP UP  ${wrapping}`), send(userMessage(wrapUp(wrapping)))
      show({ phase: 'thinking', tool: undefined, detail: undefined, thought: '' }) // The main model reads the result next
      return { content, isError }
    }

  const server = createSdkMcpServer({
    name: 'ryosanki',
    version: '1',
    // A tool a skill denies is never offered (bash is checked per command instead, for bash(...) patterns).
    tools: ([
      tool('read', 'Read a file inside the project folder (numbered lines, 500 at a time; page with offset) or list a directory. An image (png, jpg, gif, webp) comes back as the image itself, for you to look at.',
        { path: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() },
        wrap('read', a => a.path, a => (f => readImage(f) ?? readView(f, a.offset, a.limit))(inside(cwd, a.path)))), // like write and edit (user, 2026-12-13)
      tool('grep', 'Find lines matching a regular expression (case-insensitive) in a file or folder inside the project: path:line: text, at most 100. No approval needed. Use it to find the part of a big file, then read that part with offset and limit.',
        { pattern: z.string(), path: z.string().optional() },
        wrap('grep', a => `${a.pattern}${a.path ? ` in ${a.path}` : ''}`, a => grep(cwd, a.pattern, a.path))),
      tool('write', 'Create or overwrite a file inside the project folder (missing folders are created).', { path: z.string(), content: z.string() },
        wrap('write', a => a.path, a => {
          const full = inside(cwd, a.path)
          mkdirSync(dirname(full), { recursive: true }) // a new folder inside the project needs no bash mkdir (and no approval)
          writeFileSync(full, a.content)
          return `wrote ${a.content.split('\n').length} lines`
        })),
      tool('edit', 'Replace exact strings in a file inside the project folder: old_string/new_string for one change, or edits for several (applied in order, all or none). Each old_string must be unique unless replace_all. Put all the changes to a file in one call.',
        {
          path: z.string(), old_string: z.string().optional(), new_string: z.string().optional(), replace_all: z.boolean().optional(),
          edits: z.array(z.object({ old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() })).optional(),
        },
        wrap('edit', a => a.path, a => {
          const full = inside(cwd, a.path)
          const changes = [...(a.old_string !== undefined ? [{ old_string: a.old_string, new_string: a.new_string ?? '', replace_all: a.replace_all }] : []), ...(a.edits ?? [])]
          if (!changes.length) throw new Error('give old_string and new_string, or edits')
          writeFileSync(full, applyEdits(readFileSync(full, 'utf8'), changes))
          return changes.length > 1 ? `edited (${changes.length} changes)` : 'edited'
        })),
      tool('bash', `Run a shell command in the project folder (the user approves each one). Long output is cut to its first and last 50 lines. It stops after ${BASH_TIMEOUT / 1000} s unless you give a longer timeout (seconds, at most ${BASH_MAX / 1000}); a time-out stops the command and everything it started. Anything that may take more than a couple of minutes, or doesn't end on its own, runs in the background: set background and a description (e.g. builds, deploys, test suites, waiting on CI or another service, watchers, servers, conversions): it runs on across turns, you get a job number, read its output or stop it with the job tool, and Ryosanki tells you when it ends. Never send keystrokes or clicks to whatever app is in front (osascript with System Events 'keystroke' or 'key code', cliclick and the like): Ryosanki runs in that terminal, and a key there reaches it (an Esc stops this turn). To drive an app, use the computer tool; its keys go to that app only.`,
        { command: z.string(), timeout: z.number().int().min(1).max(BASH_MAX / 1000).optional(), background: z.boolean().optional(), description: z.string().optional().describe('with background: a few words the user sees in the jobs panel, e.g. "Deploy to staging"') },
        wrap('bash', a => a.command, async a => {
          // Said plainly: the main model read "denied" as "hands off this file" and stopped editing it (2026-12-12).
          if (main.denied('bash', a.command)) throw new Error("Ryosanki's skills don't allow this command. Don't try another way; tell the user.")
          if (!main.allowed('bash', a.command)) {
            const pattern = bashPattern(a.command)
            const d = await events.ask('bash', a.command, pattern && `${pattern} · THIS PROJECT`, 'MAIN')
            if (d.always && pattern) events.approve(pattern)
            if (!d.ok)
              throw new Error(d.why ? `the user declined to run this command and said: "${d.why}". Do what they said instead.` : "the user declined to run this command. Only this command was refused, not the files it touches or the task; if you don't know why, ask the user.")
          }
          return a.background ? startJob(a.command, cwd, a.description) : run(a.command, cwd, abort.signal, (a.timeout ?? BASH_TIMEOUT / 1000) * 1000)
        }, s => cap(s, 50, 50))),
      tool('job', 'A background job started with bash: what it printed since you last looked, and whether it is still running; stop: true ends it and everything it started. Output is cut to its first and last 50 lines.',
        { id: z.number().int(), stop: z.boolean().optional() },
        wrap('job', a => `${a.id}${a.stop ? ' stop' : ''}`, a => readJob(a.id, a.stop), s => cap(s, 50, 50))),
      ...(explorer ? [tool('explore', 'Ask a faster model to look through the project files (it can read and grep) and answer a question: where something is handled, how a part works, what to change. Only its answer comes back, so your own context stays small. Use it instead of several reads and greps; read yourself only the lines you then edit.',
        { question: z.string() },
        wrap('explore', a => a.question, async a => {
          const r = await explore(a.question, cwd, explorer, explorerEffort, abort, skills)
          paid(r)
          return r.answer
        }, s => (s.length > EXPLORE_MAX ? s.slice(0, EXPLORE_MAX) + '\n[answer cut]' : s)))] : []),
      ...(opsHelper && servers.length ? [tool('ops', `Give work outside the code to a helper (a faster model) with the user's connected services: read or search email, chat, issues, docs, a web page; draft or send something. Name only the servers the task needs. It reads freely, and anything it would send, post or change goes to the user for approval first. Only its short answer comes back; its full output gets a handle (ops 1 this turn, output N later): open it if you need the details, or pass it in context so the next helper doesn't search again. Servers: ${servers.map(s => `${s.name} (${s.tools.slice(0, 4).join(', ')}${s.tools.length > 4 ? ', …' : ''})`).join('; ')}.`,
        {
          task: z.string().describe('a real brief: what to find or do, and what to report back'), servers: z.array(z.enum(servers.map(s => s.name) as [string, ...string[]])).min(1),
          context: z.array(z.string()).optional().describe('handles of earlier results the helper gets in full, e.g. "ops 1" or "output 34", when it needs details already in them; an id in the task is enough otherwise'),
        },
        wrap('ops', a => `${a.servers.join(', ')}: ${a.task}`, async a => {
          const earlier = (a.context ?? []).map(h => { const text = lookup(h.trim()); if (text === undefined) throw new Error(`no ${h}; handles look like "ops 1" or "output 34"`); return `[${h}]\n${text.slice(0, OPS_CONTEXT)}` })
          const r = await ops(a.task, servers.filter(s => a.servers.includes(s.name)), opsHelper.model, opsHelper.effort, cwd, abort, events, skills, earlier)
          paid(r)
          const full = r.answer + (r.raw.length ? RAW + r.raw.join('\n\n') : '')
          opsOut.push(full)
          return full
        }, s => {
          const answer = s.split(RAW)[0]
          return (answer.length > OPS_MAX ? answer.slice(0, OPS_MAX) + '\n[answer cut]' : answer) + (s.includes(RAW) ? `\n[full output: ops ${opsOut.indexOf(s) + 1}]` : '') // by content: parallel ops calls finish in any order
        }))] : []),
      ...(explorer || (opsHelper && servers.length) ? [tool('delegate', `Hand a task to a helper model that works on it in the background while you and the user go on${explorer ? ': explore reads and greps the project' : ''}${opsHelper && servers.length ? `${explorer ? ', ' : ': '}ops works with the connected services (name the servers it needs)` : ''}. For side work that takes a while and that your next step doesn't wait on: research across the code, going through issues or a mailbox, drafting replies. Ryosanki gives you its answer when it's done, as a new message (open helper N for all of it). Helpers don't edit code. description: a few words the user sees in the background panel.`,
        {
          helper: z.enum([...(explorer ? ['explore'] : []), ...(opsHelper && servers.length ? ['ops'] : [])] as [string, ...string[]]), task: z.string().describe('a real brief: what to find or do, and what to report back'), description: z.string(),
          ...(servers.length ? { servers: z.array(z.enum(servers.map(s => s.name) as [string, ...string[]])).optional().describe('for ops: the servers it needs') } : {}),
        },
        wrap('delegate', a => `${a.helper}: ${a.description}`, a => {
          const named = servers.filter(s => (a as { servers?: string[] }).servers?.includes(s.name))
          if (a.helper === 'ops' && !named.length) throw new Error('name the servers the ops helper needs')
          const who = a.helper === 'ops' ? `OPS · ${named.map(s => s.name.toUpperCase()).join(', ')}` : 'EXPLORE'
          const helperModel = a.helper === 'ops' ? opsHelper!.model : explorer!
          return startTask({
            who, title: a.description, brief: a.task, model: modelLabel(helperModel),
            run: async ctl => {
              const stop = new AbortController()
              ctl.signal.addEventListener('abort', () => stop.abort())
              // Its requests and questions name it, so the user knows a background helper is asking.
              const as = (from = 'OPS') => `HELPER ${ctl.id} · ${from}`
              const bg = { ask: (n: string, d: string, al?: string, from?: string) => events.ask(n, d, al, as(from)), approve: events.approve, choose: (qs: Question[]) => events.choose(qs.map(q => ({ ...q, from: as(q.from) }))) }
              const r = a.helper === 'ops'
                ? await ops(a.task, named, opsHelper!.model, opsHelper!.effort, cwd, stop, bg, skills, [], { watch: stepsOf(ctl), timeout: BACKGROUND_OPS_TIMEOUT })
                : { ...(await explore(a.task, cwd, explorer!, explorerEffort, stop, skills, stepsOf(ctl))) }
              const said = r.answer.trim() || 'helper failed: it ended without an answer' // never an empty message to the main model
              const answer = said + (r.raw.length ? RAW + r.raw.join('\n\n') : '')
              return { answer, tokens: tokensIn(r.models), failed: /^(helper|worker) (failed|stopped)/.test(said) }
            },
          })
        }))] : []),
      tool('ask', `Ask the user 1–4 questions while you work, when decisions are theirs to make. Each: 2–4 options (the recommended one first, with '(recommended)' in its label), each with a short description and, when it helps to compare, a preview (code, a layout sketch, a config); multiSelect when several can apply. The user picks, or answers in their own words, may add a note, or cancels (then stop and wait for them). Don't ask what you can decide yourself.`,
        ASK_INPUT,
        wrap('ask', a => a.questions.map(q => q.question).join(' / '), a => askUser(events.choose, a.questions, 'MAIN'))),
      tool('recall', 'Search every past session of every project (keywords + meaning). Returns short hit lines.', { query: z.string() },
        wrap('recall', a => a.query, a => events.recall(a.query))),
      tool('open', `Open a past turn or a saved tool output in full by its handle ("turn 12", "output 34"${servers.length ? ', or this turn\'s "ops 1"' : ''}), 500 lines at a time; page with offset.`,
        { handle: z.string(), offset: z.number().int().min(0).optional() },
        wrap('open', a => a.handle, a => {
          const text = lookup(a.handle.trim())
          if (text === undefined) throw new Error(`no ${a.handle}; handles look like "turn 12", "output 34" or "ops 1"`)
          return page(text.split('\n'), a.offset ?? 0, READ_LINES, 'open again')
        })),
      ...(Object.keys(main.onDemand).length ? [tool('skill', 'Load the full instructions of one of your skills (listed in your instructions) by name, when it fits the task.', { name: z.enum(Object.keys(main.onDemand) as [string, ...string[]]) },
        wrap('skill', a => a.name, a => main.onDemand[a.name]))] : []),
      tool('update_state', "Replace this session's task state: goal, plan, done, todo. Keep it current.", { text: z.string() },
        wrap('update_state', () => '', a => (events.state(a.text), 'ok'))),
      ...(models.computer ? [tool('computer', "Read and drive a running Mac app through Accessibility, and see its window. action: apps (the running apps and their windows), list (an app's elements: id, role, title, description, value), wait (until an element is there and has stopped moving), screenshot (the app's window, as an image you see), press, right_click (says what menu opened), menu (right-click element, then pick item), type (text into the focused field), key (text: a key or combo like cmd+s, return, escape), menubar (item: a path like 'View > Scientific'), click_status (the app's menu bar icon; then list to see its popup). element: a title or description (steadier) or an id from the latest list (ids change when the window does). Actions wait for their element up to timeout seconds (default 5), so no sleeps are needed. The first use of an app asks the user; an app they refused stays refused: don't work around it.",
        { action: z.enum(ACTIONS), app: z.string().optional().describe('the app: name, bundle id or pid'), element: z.string().optional(), item: z.string().optional(), text: z.string().optional(), timeout: z.number().min(1).max(60).optional() },
        wrap('computer', a => callLine(a), async a => {
          const c = models.computer!
          if (a.action !== 'apps' && a.app) {
            const may = c.may(a.app, !LOOKS.includes(a.action))
            if (may === 'never') throw new Error(`${a.app} is set to NEVER in /computer: leave it alone; tell the user if you need it.`)
            if (may === 'ask') {
              const d = await events.ask('computer', `${callLine(a)}\nFirst time in ${a.app}: approving lets the main model read, screenshot and act in ${a.app}.`, `computer(${a.app}) · THIS PROJECT`, 'MAIN')
              if (!d.ok) throw new Error(d.why ? `the user declined ${a.app} and said: "${d.why}". Do what they said instead.` : `the user declined ${a.app}. Don't use it; ask them if you need it.`)
              c.grant(a.app, !!d.always)
            }
            c.used(a.app)
          }
          const r = await computer(a)
          if (typeof r === 'string') return r
          try {
            return readImage(r.image)!
          } finally {
            rmSync(r.image, { force: true })
          }
        }))] : []),
      tool('update_memory', 'Replace the project memory: decisions and facts every session of this folder needs.', { text: z.string() },
        wrap('update_memory', () => '', a => (events.memory(a.text), 'ok'))),
    ] as { name: string }[]).filter(t => t.name === 'bash' || !main.denied(t.name)) as Parameters<typeof createSdkMcpServer>[0]['tools'],
  })

  // The turn's input: the message, then what the user sends while it runs, until the result (or Esc).
  const inbox: SDKUserMessage[] = []
  let wake = () => {}
  let closed = false
  const send = (m: SDKUserMessage) => void (inbox.push(m), wake())
  const close = () => void ((closed = true), wake())
  abort.signal.addEventListener('abort', close)
  async function* input() {
    yield userMessage(prompt, images)
    while (true) {
      while (inbox.length) yield inbox.shift()!
      if (closed) return
      await new Promise<void>(r => (wake = r))
    }
  }
  let reply = ''
  let final = '' // the last step's text: the real reply; earlier steps' text is often a plan it then carried out
  let fresh = false // a step began since the last text
  let usage: Usage | undefined
  const so = { input: 0, cached: 0, written: 0, output: 0 } // the main model's steps so far (for a turn cut off before its result)
  let start = 0 // input of the first step
  let last = { input: 0, output: 0 } // the latest step
  let error: string | undefined
  try {
    const q = query({
      prompt: input(),
      options: {
        model,
        effort,
        thinking: { type: 'adaptive', display: 'summarized' }, // readable thinking summaries for the progress line
        // frozen, so it stays cached; the changing parts go in the prompt. With an explorer, one line more: without it
        // Opus never called explore in a 10-turn test (2026-12-13).
        systemPrompt: [main.system, explorer && EXPLORE_HINT, servers.length && OPS_HINT].filter(Boolean).join('\n'),
        cwd,
        tools: [], // no built-in tools
        mcpServers: { ryosanki: server },
        allowedTools: ['read', 'grep', 'write', 'edit', 'bash', 'job', 'delegate', 'ask', 'recall', 'open', 'update_state', 'update_memory', 'explore', 'ops', 'skill', 'computer'].map(t => `mcp__ryosanki__${t}`),
        strictMcpConfig: true,
        settingSources: [], // ~/.claude/settings.json can't change model, tools or hooks
        // Connectors: ~75k tokens of schemas per step otherwise. Auto memory: Claude Code's MEMORY.md for this
        // folder would be injected (Ryosanki has its own project memory). Cache: 5-minute writes ($5/MTok) instead of the
        // subscription default of 1 hour ($8): Ryosanki rebuilds its message every turn, so only the ~2.2k fixed part
        // could outlive a turn; cache writes were 52% of a 22-turn session's cost (DECISIONS.md, 2026-12-13).
        settings: SDK_SETTINGS,
        persistSession: false, // Ryosanki keeps the history; nothing goes to ~/.claude/projects
        includePartialMessages: true,
        abortController: abort,
        maxTurns: MAX_STEPS,
      },
    })
    q.getContextUsage({ detail: 'summary' }).then(u => void (window = Math.min(u.rawMaxTokens || window, WINDOW_CAP)), () => {})
    for await (const m of q) {
      if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') {
        reply += m.event.delta.text
        if (fresh) (final = ''), (fresh = false)
        final += m.event.delta.text
        events.text(m.event.delta.text)
        streamed += m.event.delta.text.length
        show({})
      } else if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'thinking_delta') {
        thought += m.event.delta.thinking
        show({ thought })
      } else if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'input_json_delta') {
        streamed += m.event.delta.partial_json.length
        show({})
      } else if (m.type === 'system' && m.subtype === 'thinking_tokens') {
        thinking += m.estimated_tokens_delta
        show({})
      } else if (m.type === 'stream_event' && m.event.type === 'content_block_stop' && blocks[m.event.index] === 'thinking') {
        events.thought(thought, Date.now() - now.since)
        show({ thought: '' })
      } else if (m.type === 'stream_event' && m.event.type === 'content_block_start') {
        const b = m.event.content_block
        blocks[m.event.index] = b.type
        if (b.type === 'thinking') (thought = ''), show({ phase: 'thinking', tool: undefined, detail: undefined, thought: '' })
        else if (b.type === 'text') show({ phase: 'writing', tool: undefined, detail: undefined })
        else if (b.type === 'tool_use') show({ phase: 'calling', tool: b.name.replace(/^mcp__ryosanki__/, ''), detail: undefined })
      } else if (m.type === 'stream_event' && m.event.type === 'message_start') {
        const u = m.event.message.usage
        last = { input: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: 0 }
        so.input += last.input
        so.cached += u.cache_read_input_tokens ?? 0
        so.written += u.cache_creation_input_tokens ?? 0
        start ||= last.input
        const step = now.step + 1
        const full = Math.round((last.input / window) * 100)
        if (last.input >= STOP_AT * window) stop({ handover: `CONTEXT ${full}%` })
        else if (!wrapping && (step >= WRAP_STEPS || last.input >= WRAP_AT * window)) wrapping = step >= WRAP_STEPS ? `STEP ${step} OF ${MAX_STEPS}` : `CONTEXT ${full}%`
        streamed = 0
        thinking = 0
        blocks.length = 0
        show({ phase: 'thinking', tool: undefined, detail: undefined, step: now.step + 1 })
        fresh = true
        if (reply && !reply.endsWith('\n')) {
          reply += '\n\n' // text from the next step starts a new paragraph
          events.text('\n\n')
        }
      } else if (m.type === 'stream_event' && m.event.type === 'message_delta') {
        last.output = m.event.usage.output_tokens
        outDone += last.output
        so.output += last.output
        streamed = 0
        thinking = 0
        show({})
      }
      else if (m.type === 'assistant' && m.error) error = m.error === 'rate_limit' ? 'Claude usage limit reached.' : `Claude error: ${m.error}.`
      else if (m.type === 'rate_limit_event' && m.rate_limit_info.status === 'rejected') {
        const at = m.rate_limit_info.resetsAt
        error = `Claude usage limit reached${at ? `; resets ${new Date(at * 1000).toLocaleString()}` : ''}.`
      } else if (m.type === 'result') {
        const u = m.usage
        const input = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
        const thinking = Object.values(m.modelUsage).reduce((n, x) => n + (x.thinkingTokens ?? 0), 0)
        usage = { input, cached: u.cache_read_input_tokens, written: u.cache_creation_input_tokens, output: u.output_tokens, thinking, steps: now.step, start, cost: m.total_cost_usd + helper.cost, added: last.input + last.output - start, ...(helper.cost && { helper }), models: [...tokensOf('main', m.modelUsage).map(x => (x.model === model ? x : { ...x, role: 'sdk' })), ...helpers] }
        if (m.subtype === 'error_max_turns') stopped ??= { handover: `STEP LIMIT ${MAX_STEPS}` }
        else if (m.subtype !== 'success') error ??= m.errors.join(' ') || m.subtype
        close() // the CLI exits once its input ends
      }
    }
  } catch (e) {
    error = abort.signal.aborted ? 'Interrupted.' : (e as Error).message
  }
  if (stopped) error = stopped.error // Ryosanki's own stop: a loop is an error, a handover isn't
  // Cut off: wait a moment for calls winding down, record the rest as interrupted, and count the tokens from what each
  // step reported (the backend's final usage never came), the helpers' calls included.
  if (pending.size) await Promise.race([Promise.allSettled([...pending]), new Promise(ok => setTimeout(ok, 3000))])
  returned = true
  for (const c of running.values()) tools.push({ ...c, output: `(interrupted while running${error ? `: ${error}` : ''})` })
  if (!usage && (so.input || helpers.length))
    usage = { ...so, steps: now.step, start, cost: helper.cost, added: last.input + last.output - start, partial: true, ...(helper.cost && { helper }), models: [...(so.input ? [{ role: 'main', model, ...so }] : []), ...helpers] }
  // The main model wrapped up as asked: it ends with the mark (taken out of the reply).
  const marked = !stopped && !error && told && reply.trim().endsWith(CONTINUE_MARK)
  const handover = stopped?.handover ?? (marked ? wrapping : undefined)
  const unmark = (t: string) => (marked ? t.trim().slice(0, -CONTINUE_MARK.length) : t).trim()
  return { reply: unmark(reply), final: unmark(final), tools, usage, error, ...(handover && { handover }) }
}
