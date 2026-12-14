// Claude backend: one Agent SDK query per user message, signed in with the user's own Claude login.
// Rime owns the context (system prompt + project memory + task state + last turns, assembled fresh) and
// the tools: Claude Code's built-in tools, MCP servers, claude.ai connectors and settings are all off, so
// every tool output passes through Rime and is capped before the model sees it. Within a turn the SDK
// runs its own loop (steps append); between turns Rime rebuilds the prompt.
// ponytail: no per-step stubbing (maxTurns: 1 + sessionStore) yet; add when browser screenshots land.
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { createSdkMcpServer, query, tool, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { cap, page, SYSTEM, type Answer, type Image, type Question, type ToolCall, type Usage as TurnUsage } from './context.ts'

// The models Rime offers (/model); the default is Sonnet: in the tests of 2026-12-13 it did everything Opus did at
// ~40% of the cost and ~55% of the time (DECISIONS.md, "Orchestration with Claude models").
export const MODELS = {
  haiku: { id: 'claude-haiku-5-5', label: 'HAIKU 5.5', cost: '¢', speed: 'FAST' },
  sonnet: { id: 'claude-sonnet-5-5', label: 'SONNET 5.5', cost: '$', speed: 'FAST' },
  opus: { id: 'claude-opus-5-5', label: 'OPUS 5.5', cost: '$$$', speed: 'SLOW' },
} as const
export type ModelName = keyof typeof MODELS
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]
// The jobs Rime gives Claude models, each picked in /model (design B, 2026-12-13): main runs the turn; explore reads
// and greps for it (the explore tool); summary writes one line per turn; rerank picks the past turns worth sending.
// effort: the default for roles whose effort matters. Summary and rerank have none (removed again 2026-12-13): one short
// step with a one-line or one-array answer, low effort changed nothing (1.97 vs 1.98 s), and the rerank test ran without.
export const ROLES = {
  main: { label: 'MAIN', choices: ['sonnet', 'opus'], model: 'sonnet', effort: 'high' },
  explore: { label: 'EXPLORE', choices: ['haiku', 'sonnet'], model: 'haiku', effort: 'low' },
  summary: { label: 'SUMMARY', choices: ['haiku', 'sonnet'], model: 'haiku' },
  rerank: { label: 'RERANK', choices: ['haiku', 'sonnet'], model: 'haiku' },
} as const satisfies Record<string, { label: string; choices: readonly ModelName[]; model: ModelName; effort?: Effort }>
export type Role = keyof typeof ROLES
export const DEFAULT_MODEL: ModelName = ROLES.main.model
export const DEFAULT_EFFORT: Effort = ROLES.main.effort
export const EXPLORER = MODELS[ROLES.explore.model].id
const READ_LINES = 500 // a read shows this many lines from offset; the model pages with offset
const BASH_TIMEOUT = 120_000

// input/cached/output: the whole turn. start: what the first step sent (Rime's call plus the SDK's fixed
// part); added: what the turn's steps added on top (replies, tool calls, tool results).
export type Usage = TurnUsage & { added: number; helper?: { input: number; output: number; cost: number } }
// What Claude is doing right now, for the live step block: thinking (thought: its thinking summary so far),
// writing its reply, writing a tool call, or a tool running (detail: its input). since: when this started;
// step counts model calls in the turn; out: output tokens so far (estimated for the step in progress).
export type Activity = { phase: 'thinking' | 'writing' | 'calling' | 'running'; tool?: string; detail?: string; thought?: string; since: number; step: number; out: number }
export type Events = {
  activity: (a: Activity) => void
  thought: (summary: string, ms: number) => void // a finished thinking block: its summary and how long it took
  text: (delta: string) => void // reply text as it streams
  // A finished tool call: full output, what the model saw, how long it ran, whether it failed.
  tool: (call: ToolCall, seen: string, ms: number, failed: boolean) => void
  ask: (name: string, detail: string) => Promise<boolean> // permission prompt (提訴)
  // Questions for the user (the ask tool, 質問): one answer each (options picked, own words, note); undefined = skipped.
  choose: (qs: Question[]) => Promise<(Answer | undefined)[]>
  memory: (text: string) => void // update_memory
  state: (text: string) => void // update_state
  recall: (query: string) => Promise<string> // hybrid search over every session, as hit lines
  open: (handle: string) => string | undefined // a past turn or tool output in full, by handle
  // Messages the user sent while Claude worked, taken right after a tool finishes: they go in with its result, so
  // Claude reads them at its next step (DECISIONS.md, steering, 2026-12-13).
  take: () => { text: string; images: Image[] }[]
}
export type Result = { reply: string; tools: ToolCall[]; usage?: Usage; error?: string }
// Which Claude models do the work: model runs the steps; explorer: a cheaper model behind an explore tool that reads
// and greps the project and returns only its answer (none: no explore tool). The advisor option (a stronger model
// consulted mid-turn) was tested and removed on 2026-12-13: it cost about as much as Opus alone.
export type Models = { effort?: Options['effort']; model?: string; explorer?: string | null; explorerEffort?: Effort }

// A path inside the project folder, or an error: write and edit stay in the folder Rime started in.
export function inside(cwd: string, path: string) {
  const full = resolve(cwd, path)
  const rel = relative(cwd, full)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${path} is outside the project folder ${cwd}`)
  return full
}

// Lines matching a regular expression, as path:line: text, in a file or a folder (recursively; dot folders,
// node_modules, binary and files over 1MB skipped). No approval: it only reads, like read. Lets Claude find the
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

const run = (command: string, cwd: string, signal: AbortSignal) =>
  new Promise<string>(done =>
    execFile('bash', ['-c', command], { cwd, timeout: BASH_TIMEOUT, maxBuffer: 64 << 20, signal }, (err, stdout, stderr) => {
      const code = err ? ` (exit ${(err as { code?: unknown }).code ?? err.message})` : ''
      done(stripVTControlCharacters(`${stdout}${stderr}`).trimEnd() + (code ? `\n[exited${code}]` : ''))
    }),
  )

// A pasted image goes in the message it was pasted into only; later turns see its [Image #n] placeholder.
const userMessage = (text: string, images: Image[] = []): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: [...images.map(i => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media, data: i.data } })), { type: 'text', text }] },
  parent_tool_use_id: null,
})

// One call, one step, no tools: the small jobs (summaries, picking relevant turns). Throws when the call fails
// (offline, usage limit), so the caller falls back.
async function oneShot(prompt: string, system: string, model: string) {
  for await (const m of query({
    prompt,
    options: {
      model, systemPrompt: system, tools: [], settingSources: [], strictMcpConfig: true, maxTurns: 1,
      settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false, promptCacheTtl: '5m' }, persistSession: false,
    },
  }))
    if (m.type === 'result') {
      if (m.subtype !== 'success') throw new Error(m.subtype)
      return m.result.trim()
    }
  throw new Error('no result')
}

// One line per finished turn (Haiku by default): replaced MiniCPM5-2B on 2026-12-13, right on 22/22 real turns vs
// 20/22, ~2 s and ~$0.0004 a turn, no 1.6GB download (DECISIONS.md). The instruction comes after the turn (with it
// first, small models summarized only the last request they read).
export const SUMMARY_PROMPT = 'Summarize the turn above in one line (at most 30 words): what the user asked for (all of it) and what was done, naming the files it touched. Output only the line.'
export const summarize = async (text: string, model: string = EXPLORER) =>
  (await oneShot(`${text}\n\n${SUMMARY_PROMPT}`, 'You write one-line summaries of coding-agent turns.', model)).split('\n')[0].replace(/^["'`]|["'`]$/g, '')

// Which of the candidate turns help answer the question, best first, at most 3 (indexes into candidates). Replaced
// Qwen3-Reranker-0.6B on 2026-12-13: on the 40-question set the answer was sent for 31/40 vs 24/40, first 26 vs 20,
// noise 4/40 vs 6/40, ~1.7 s and ~$0.0004 a message (DECISIONS.md).
export async function pickRelevant(question: string, candidates: string[], model: string = EXPLORER) {
  const list = candidates.map((c, i) => `[${i + 1}] ${c}`).join('\n\n')
  const reply = await oneShot(
    `Question: ${question}\n\nCandidates (past turns from this project):\n\n${list}\n\nWhich candidates contain information that helps answer the question? Reply with a JSON array of their numbers, best first, at most 3, or [] if none does. Output only the array.`,
    'You pick which past conversation turns help answer a question. Reply with only a JSON array of candidate numbers.',
    model,
  )
  return parsePicks(reply, candidates.length)
}
// The first [...] in the reply as candidate numbers (1-based) → indexes: valid, unique, at most 3.
export function parsePicks(reply: string, n: number) {
  const picked = JSON.parse(reply.match(/\[[^\]]*\]/)?.[0] ?? '[]') as unknown[]
  return [...new Set(picked.map(Number).filter(x => Number.isInteger(x) && x >= 1 && x <= n).map(x => x - 1))].slice(0, 3)
}

// The explorer: a cheaper model with read and grep only, its own steps, its own small context; Claude gets its answer.
// cost: its tokens and the SDK's API-price estimate, added to the turn's usage.
const EXPLORE_HINT = 'To find or understand code, ask explore first instead of reading and grepping yourself: a faster model does the looking and only its answer enters your context. Read yourself only the lines you are about to edit.'
const EXPLORE_MAX = 4000 // characters of the answer Claude sees
async function explore(question: string, cwd: string, model: string, effort: Effort, abort: AbortController) {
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
    ],
  })
  let answer = ''
  let used = { input: 0, output: 0, cost: 0 }
  for await (const m of query({
    prompt: `${question}

Answer only what was asked, briefly, with file:line references and the exact code lines that matter.`,
    options: {
      model, effort, systemPrompt: 'You explore a code project with read and grep and answer questions about it. Be brief and exact.', cwd,
      tools: [], mcpServers: { files: server }, allowedTools: ['mcp__files__read', 'mcp__files__grep'], strictMcpConfig: true, settingSources: [],
      settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false, promptCacheTtl: '5m' }, persistSession: false, abortController: abort, maxTurns: 20,
    },
  })) {
    if (m.type === 'result') {
      const u = m.usage
      used = { input: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, output: u.output_tokens, cost: m.total_cost_usd }
      answer = m.subtype === 'success' ? m.result : `explore failed: ${m.subtype}`
    }
  }
  return { answer, used }
}

export async function claudeTurn(prompt: string, cwd: string, events: Events, abort: AbortController, images: Image[] = [], models: Models = {}): Promise<Result> {
  const { effort = DEFAULT_EFFORT, model = MODELS[DEFAULT_MODEL].id, explorer = EXPLORER, explorerEffort = ROLES.explore.effort } = models
  let helper = { input: 0, output: 0, cost: 0 } // the explorer's calls this turn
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
  const wrap =
    <A>(name: string, input: (a: A) => string, f: (a: A) => string | Promise<string>, view = (s: string) => s) =>
    async (a: A) => {
      let output: string
      let isError = false
      show({ phase: 'running', tool: name, detail: input(a).split('\n')[0] })
      const started = Date.now()
      try {
        output = await f(a)
      } catch (e) {
        output = `Error: ${(e as Error).message}`
        isError = true
      }
      const call = { name, input: input(a), output }
      const seen = view(output)
      tools.push(call)
      events.tool(call, seen, Date.now() - started, isError)
      // Written to the CLI before the result, on the same pipe: queued there when the result lands, so the next
      // step has them (checked with a real turn, 2026-12-13). After a tool result there is always a next step.
      for (const m of events.take()) send(userMessage(m.text, m.images))
      show({ phase: 'thinking', tool: undefined, detail: undefined, thought: '' }) // Claude reads the result next
      return { content: [{ type: 'text' as const, text: seen }], isError }
    }

  const server = createSdkMcpServer({
    name: 'rime',
    version: '1',
    tools: [
      tool('read', 'Read a file inside the project folder (numbered lines, 500 at a time; page with offset) or list a directory.',
        { path: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() },
        wrap('read', a => a.path, a => readView(inside(cwd, a.path), a.offset, a.limit))), // like write and edit (user, 2026-12-13)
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
      tool('bash', 'Run a shell command in the project folder (the user approves each one). Long output is cut to its first and last 50 lines.',
        { command: z.string() },
        wrap('bash', a => a.command, async a => {
          // Said plainly: Claude read "denied" as "hands off this file" and stopped editing it (2026-12-12).
          if (!(await events.ask('bash', a.command)))
            throw new Error("the user declined to run this command. Only this command was refused, not the files it touches or the task; if you don't know why, ask the user.")
          return run(a.command, cwd, abort.signal)
        }, s => cap(s, 50, 50))),
      ...(explorer ? [tool('explore', 'Ask a faster model to look through the project files (it can read and grep) and answer a question: where something is handled, how a part works, what to change. Only its answer comes back, so your own context stays small. Use it instead of several reads and greps; read yourself only the lines you then edit.',
        { question: z.string() },
        wrap('explore', a => a.question, async a => {
          const r = await explore(a.question, cwd, explorer, explorerEffort, abort)
          helper = { input: helper.input + r.used.input, output: helper.output + r.used.output, cost: helper.cost + r.used.cost }
          return r.answer
        }, s => (s.length > EXPLORE_MAX ? s.slice(0, EXPLORE_MAX) + '\n[answer cut]' : s)))] : []),
      tool('ask', "Ask the user 1–4 questions while you work, when decisions are theirs to make. Each: 2–4 options (the recommended one first, with '(recommended)' in its label), each with a short description and, when it helps to compare, a preview (code, a layout sketch, a config); multiSelect when several can apply. The user picks, or answers in their own words, may add a note, or skips. Don't ask what you can decide yourself.",
        {
          questions: z.array(z.object({
            question: z.string(), header: z.string().optional().describe('a short label, at most 12 characters, e.g. STORAGE'), multiSelect: z.boolean().optional(),
            options: z.array(z.object({ label: z.string(), description: z.string().optional(), preview: z.string().optional() })).min(2).max(4),
          })).min(1).max(4),
        },
        wrap('ask', a => a.questions.map(q => q.question).join(' / '), async a => {
          const answers = await events.choose(a.questions)
          const lines = a.questions.map((q, i) => {
            const r = answers[i]
            const head = `${q.header || `Question ${i + 1}`} (${q.question})`
            if (!r) return `${head}: skipped`
            const what = [r.picked.join(', '), r.text && `in their own words: ${r.text}`].filter(Boolean).join('; ')
            return `${head}: ${what}${r.note ? `\n  note: ${r.note}` : ''}`
          })
          return lines.join('\n') + (answers.some(r => !r) ? '\nFor a skipped question, decide yourself if you can, or ask in your reply.' : '')
        })),
      tool('recall', 'Search every past session of every project (keywords + meaning). Returns short hit lines.', { query: z.string() },
        wrap('recall', a => a.query, a => events.recall(a.query))),
      tool('open', 'Open a past turn or a saved tool output in full by its handle ("turn 12", "output 34"), 500 lines at a time; page with offset.',
        { handle: z.string(), offset: z.number().int().min(0).optional() },
        wrap('open', a => a.handle, a => {
          const text = events.open(a.handle.trim())
          if (text === undefined) throw new Error(`no ${a.handle}; handles look like "turn 12" or "output 34"`)
          return page(text.split('\n'), a.offset ?? 0, READ_LINES, 'open again')
        })),
      tool('update_state', "Replace this session's task state: goal, plan, done, todo. Keep it current.", { text: z.string() },
        wrap('update_state', () => '', a => (events.state(a.text), 'ok'))),
      tool('update_memory', 'Replace the project memory: decisions and facts every session of this folder needs.', { text: z.string() },
        wrap('update_memory', () => '', a => (events.memory(a.text), 'ok'))),
    ],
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
  let usage: Usage | undefined
  let start = 0 // input of the first step
  let last = { input: 0, output: 0 } // the latest step
  let error: string | undefined
  try {
    for await (const m of query({
      prompt: input(),
      options: {
        model,
        effort,
        thinking: { type: 'adaptive', display: 'summarized' }, // readable thinking summaries for the progress line
        // frozen, so it stays cached; the changing parts go in the prompt. With an explorer, one line more: without it
        // Opus never called explore in a 10-turn test (2026-12-13).
        systemPrompt: explorer ? `${SYSTEM}\n${EXPLORE_HINT}` : SYSTEM,
        cwd,
        tools: [], // no built-in tools
        mcpServers: { rime: server },
        allowedTools: ['read', 'grep', 'write', 'edit', 'bash', 'ask', 'recall', 'open', 'update_state', 'update_memory', 'explore'].map(t => `mcp__rime__${t}`),
        strictMcpConfig: true,
        settingSources: [], // ~/.claude/settings.json can't change model, tools or hooks
        // Connectors: ~75k tokens of schemas per step otherwise. Auto memory: Claude Code's MEMORY.md for this
        // folder would be injected (Rime has its own project memory). Cache: 5-minute writes ($5/MTok) instead of the
        // subscription default of 1 hour ($8): Rime rebuilds its message every turn, so only the ~2.2k fixed part
        // could outlive a turn; cache writes were 52% of a 22-turn session's cost (DECISIONS.md, 2026-12-13).
        settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false, promptCacheTtl: '5m' },
        persistSession: false, // Rime keeps the history; nothing goes to ~/.claude/projects
        includePartialMessages: true,
        abortController: abort,
        maxTurns: 100,
      },
    })) {
      if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') {
        reply += m.event.delta.text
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
        else if (b.type === 'tool_use') show({ phase: 'calling', tool: b.name.replace(/^mcp__rime__/, ''), detail: undefined })
      } else if (m.type === 'stream_event' && m.event.type === 'message_start') {
        const u = m.event.message.usage
        last = { input: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: 0 }
        start ||= last.input
        streamed = 0
        thinking = 0
        blocks.length = 0
        show({ phase: 'thinking', tool: undefined, detail: undefined, step: now.step + 1 })
        if (reply && !reply.endsWith('\n')) {
          reply += '\n\n' // text from the next step starts a new paragraph
          events.text('\n\n')
        }
      } else if (m.type === 'stream_event' && m.event.type === 'message_delta') {
        last.output = m.event.usage.output_tokens
        outDone += last.output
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
        usage = { input, cached: u.cache_read_input_tokens, written: u.cache_creation_input_tokens, output: u.output_tokens, thinking, steps: m.num_turns, start, cost: m.total_cost_usd + helper.cost, added: last.input + last.output - start, ...(helper.cost && { helper }) }
        if (m.subtype !== 'success') error ??= m.errors.join(' ') || m.subtype
        close() // the CLI exits once its input ends
      }
    }
  } catch (e) {
    error = abort.signal.aborted ? 'Interrupted.' : (e as Error).message
  }
  return { reply: reply.trim(), tools, usage, error }
}
