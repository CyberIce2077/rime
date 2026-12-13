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
import { createSdkMcpServer, query, tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { cap, page, SYSTEM, type Image, type ToolCall, type Usage as TurnUsage } from './context.ts'

export const MODEL = 'claude-opus-5-5'
const READ_LINES = 500 // a read shows this many lines from offset; the model pages with offset
const BASH_TIMEOUT = 120_000

// input/cached/output: the whole turn. start: what the first step sent (Rime's call plus the SDK's fixed
// part); added: what the turn's steps added on top (replies, tool calls, tool results).
export type Usage = TurnUsage & { added: number }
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
  memory: (text: string) => void // update_memory
  state: (text: string) => void // update_state
  recall: (query: string) => Promise<string> // hybrid search over every session, as hit lines
  open: (handle: string) => string | undefined // a past turn or tool output in full, by handle
  // Messages the user sent while Claude worked, taken right after a tool finishes: they go in with its result, so
  // Claude reads them at its next step (DECISIONS.md, steering, 2026-12-13).
  take: () => { text: string; images: Image[] }[]
}
export type Result = { reply: string; tools: ToolCall[]; usage?: Usage; error?: string }

// A path inside the project folder, or an error: write and edit stay in the folder Rime started in.
function inside(cwd: string, path: string) {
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

export async function claudeTurn(prompt: string, cwd: string, events: Events, abort: AbortController, images: Image[] = []): Promise<Result> {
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
      tool('read', 'Read a file (numbered lines, 500 at a time; page with offset) or list a directory.',
        { path: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() },
        wrap('read', a => a.path, a => readView(resolve(cwd, a.path), a.offset, a.limit))),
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
        model: MODEL,
        effort: 'high',
        thinking: { type: 'adaptive', display: 'summarized' }, // readable thinking summaries for the progress line
        systemPrompt: SYSTEM, // frozen, so it stays cached; the changing parts go in the prompt
        cwd,
        tools: [], // no built-in tools
        mcpServers: { rime: server },
        allowedTools: ['read', 'grep', 'write', 'edit', 'bash', 'recall', 'open', 'update_state', 'update_memory'].map(t => `mcp__rime__${t}`),
        strictMcpConfig: true,
        settingSources: [], // ~/.claude/settings.json can't change model, tools or hooks
        // Connectors: ~75k tokens of schemas per step otherwise. Auto memory: Claude Code's MEMORY.md for this
        // folder would be injected (Rime has its own project memory).
        settings: { disableClaudeAiConnectors: true, autoMemoryEnabled: false },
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
        usage = { input, cached: u.cache_read_input_tokens, output: u.output_tokens, steps: m.num_turns, start, added: last.input + last.output - start }
        if (m.subtype !== 'success') error ??= m.errors.join(' ') || m.subtype
        close() // the CLI exits once its input ends
      }
    }
  } catch (e) {
    error = abort.signal.aborted ? 'Interrupted.' : (e as Error).message
  }
  return { reply: reply.trim(), tools, usage, error }
}
