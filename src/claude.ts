// Claude backend: one Agent SDK query per user message, signed in with the user's own Claude login.
// Rime owns the context (system prompt + project memory + task state + last turns, assembled fresh) and
// the tools: Claude Code's built-in tools, MCP servers, claude.ai connectors and settings are all off, so
// every tool output passes through Rime and is capped before the model sees it. Within a turn the SDK
// runs its own loop (steps append); between turns Rime rebuilds the prompt.
// ponytail: no per-step stubbing (maxTurns: 1 + sessionStore) yet; add when browser screenshots land.
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { createSdkMcpServer, query, tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { cap, SYSTEM, type Image, type ToolCall } from './context.ts'

export const MODEL = 'claude-opus-5-5'
const READ_LINES = 500 // a read shows this many lines from offset; the model pages with offset
const BASH_TIMEOUT = 120_000

// input/cached/output: the whole turn. start: what the first step sent (Rime's call plus the SDK's fixed
// part); added: what the turn's steps added on top (replies, tool calls, tool results).
export type Usage = { input: number; cached: number; output: number; steps: number; start: number; added: number }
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
}
export type Result = { reply: string; tools: ToolCall[]; usage?: Usage; error?: string }

// A path inside the project folder, or an error: write and edit stay in the folder Rime started in.
function inside(cwd: string, path: string) {
  const full = resolve(cwd, path)
  const rel = relative(cwd, full)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${path} is outside the project folder ${cwd}`)
  return full
}

// Lines offset+1 … offset+limit with numbers, like cat -n; a directory lists its entries.
export function readView(full: string, offset = 0, limit = READ_LINES) {
  if (statSync(full).isDirectory())
    return readdirSync(full, { withFileTypes: true }).map(e => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n')
  const lines = readFileSync(full, 'utf8').split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop() // the file's final newline isn't a line
  const shown = lines.slice(offset, offset + limit).map((l, i) => `${String(offset + i + 1).padStart(6)}\t${l}`)
  const left = lines.length - offset - shown.length
  return shown.join('\n') + (left > 0 ? `\n[${left} more lines; read again with offset ${offset + shown.length}]` : '')
}

// Exact string replacement; the old text must occur once unless all is set.
export function replace(text: string, old: string, next: string, all = false) {
  const n = old ? text.split(old).length - 1 : 0
  if (!n) throw new Error('old_string not found')
  if (n > 1 && !all) throw new Error(`old_string occurs ${n} times; add context to make it unique or set replace_all`)
  return all ? text.split(old).join(next) : text.replace(old, () => next)
}

const run = (command: string, cwd: string, signal: AbortSignal) =>
  new Promise<string>(done =>
    execFile('bash', ['-c', command], { cwd, timeout: BASH_TIMEOUT, maxBuffer: 64 << 20, signal }, (err, stdout, stderr) => {
      const code = err ? ` (exit ${(err as { code?: unknown }).code ?? err.message})` : ''
      done(stripVTControlCharacters(`${stdout}${stderr}`).trimEnd() + (code ? `\n[exited${code}]` : ''))
    }),
  )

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
      tool('write', 'Create or overwrite a file inside the project folder.', { path: z.string(), content: z.string() },
        wrap('write', a => a.path, a => (writeFileSync(inside(cwd, a.path), a.content), `wrote ${a.content.split('\n').length} lines`))),
      tool('edit', 'Replace an exact string in a file inside the project folder. old_string must be unique unless replace_all.',
        { path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
        wrap('edit', a => a.path, a => {
          const full = inside(cwd, a.path)
          writeFileSync(full, replace(readFileSync(full, 'utf8'), a.old_string, a.new_string, a.replace_all))
          return 'edited'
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
      tool('update_state', "Replace this session's task state: goal, plan, done, todo. Keep it current.", { text: z.string() },
        wrap('update_state', () => '', a => (events.state(a.text), 'ok'))),
      tool('update_memory', 'Replace the project memory: decisions and facts every session of this folder needs.', { text: z.string() },
        wrap('update_memory', () => '', a => (events.memory(a.text), 'ok'))),
    ],
  })

  // A pasted image goes in the first message only; later turns see its [Image #n] placeholder.
  const user: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: [...images.map(i => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media, data: i.data } })), { type: 'text', text: prompt }] },
    parent_tool_use_id: null,
  }
  let reply = ''
  let usage: Usage | undefined
  let start = 0 // input of the first step
  let last = { input: 0, output: 0 } // the latest step
  let error: string | undefined
  try {
    for await (const m of query({
      prompt: images.length ? (async function* () { yield user })() : prompt,
      options: {
        model: MODEL,
        effort: 'high',
        thinking: { type: 'adaptive', display: 'summarized' }, // readable thinking summaries for the progress line
        systemPrompt: SYSTEM, // frozen, so it stays cached; the changing parts go in the prompt
        cwd,
        tools: [], // no built-in tools
        mcpServers: { rime: server },
        allowedTools: ['read', 'write', 'edit', 'bash', 'recall', 'update_state', 'update_memory'].map(t => `mcp__rime__${t}`),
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
      }
    }
  } catch (e) {
    error = abort.signal.aborted ? 'Interrupted.' : (e as Error).message
  }
  return { reply: reply.trim(), tools, usage, error }
}
