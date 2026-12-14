// Per-call prompt assembly: system prompt + project memory + task state + last N turns.
// Older turns drop out; tool output is capped before the model sees it.

// output is the full output; id: its handle once saved (`open output <id>` pages through it).
export type ToolCall = { name: string; input: string; output: string; id?: number }
export type Image = { data: string; media: 'image/png' } // a pasted image, base64; sent with its message only
// A question Claude asks mid-turn (the ask tool): 2–4 options, each with an optional description and preview;
// multiSelect: the user may check several. The answer: the chosen options' labels and/or the user's own words, and
// an optional note; undefined = skipped.
export type Question = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string; preview?: string }[] }
export type Answer = { picked: string[]; text?: string; note?: string }
// tokens: what the turn added to the context (the message, every step's output and tool results), from
// Claude's usage; missing for turns from before real counts, which are estimated.
// steps: what the turn's steps showed (kanji, row text, time, failed, a thinking step's full summary), kept so
// a resumed session shows the same rows; never sent to the model.
// pre: done by Rime before Claude starts (the history search), numbered 第零段.
// said: a message the user sent while Claude worked, delivered to Claude at this point of the turn (text: as typed).
export type Step = { kanji: string; text: string; ms: number; failed?: boolean; thought?: string; pre?: boolean; said?: string }
// The messages a turn got while it ran, as lines for Claude and search.
export const during = (steps: Step[] = []) => steps.flatMap(s => (s.said ? [`user (sent during the turn): ${s.said}`] : []))
// What the turn cost, from Claude: input over all steps, of it cached (read from the cache) and written (cache
// writes), output (of it thinking), steps, the first step's input, and the SDK's cost estimate at API prices (USD).
// written, thinking and cost are missing on turns from before 2026-12-13.
export type Usage = { input: number; cached: number; written?: number; output: number; thinking?: number; steps: number; start: number; cost?: number }
// id: the turn's handle once saved (`open turn <id>`).
// summary: one line written by the small model after the turn, sent for turns older than the last few.
// meter: the sizes line under the reply (groups of KEY:VALUE pairs), saved so a resumed session shows it again.
export type Turn = { user: string; tools: ToolCall[]; reply: string; tokens?: number; steps?: Step[]; usage?: Usage; meter?: [string, string][][]; id?: number; summary?: string }
// A past turn found relevant to the message (automatic retrieval), shown under "# Relevant history".
export type Related = { id: number; date: string; title: string; user: string; reply: string }

// Frozen (no dates, no paths) so it stays in the prompt cache; everything that changes goes in the message.
export const SYSTEM = `You are Rime, a coding agent working in the user's terminal, in the project folder.
Each message shows you the project memory, this session's task state and only the last few turns, not the whole history. Older turns are gone from view: relevant ones are shown under "Relevant history"; use recall to search for more, and open to read a past turn or a cut tool output in full by its handle (turn 12, output 34).
Keep the task state current with update_state (goal, plan, done, todo), so "what is left" can be answered from it. Put decisions and facts every session of this folder needs in the project memory with update_memory. Both replace the whole text.
Tool output is cut to its start and end; read files in pages with offset. Each bash command needs the user's approval, so prefer read and grep for looking at files. For a big file (a few hundred lines or more), find the part you need with grep and read only that part (offset, limit), instead of reading the whole file again.
Each step resends the whole conversation, so make independent tool calls in the same step (several reads at once), and put all the changes to a file in one edit call with edits.
When a decision is the user's to make (real alternatives you can't settle yourself), ask with the ask tool instead of guessing, the recommended option first; don't ask what you can decide.
To change an existing file, use edit, even for many changes; rewrite it with write only when most of it changes. Everything you write is output, the most expensive part of a step.
Be brief: the user reads your replies in a terminal.`

export const KEEP_TURNS = 4
export const SUMMARY_TURNS = 15 // turns before the last KEEP_TURNS sent as one-line summaries (~30 tokens each)
// The last turn's tool calls: output keeps its first and last 5 lines, input its first 500 characters. The turns
// before it list their tool calls on one line, with the handles. The rest stays one `open` away. Claude re-reads
// what it needs anyway (DECISIONS.md, the weather session: 14.5k → 7.1k, then ~15k → ~6k real).
export const OLD_LINES = 5
const OLD_INPUT = 500

// Characters per token: code-heavy messages run ~2, prose ~4 (measured on real turns, 2026-12-13). Set from
// Claude's real count after every turn (main.ts), within 1.5–4.5.
let perToken = 2.5
export const tokens = (s: string) => Math.ceil(s.length / perToken)
export const calibrate = (chars: number, real: number) => void (perToken = Math.min(4.5, Math.max(1.5, chars / real)))

// handle: the saved output's id, so the elided lines can be opened.
export function cap(output: string, head = 20, tail = 20, handle?: number): string {
  const lines = output.split('\n')
  if (lines.length <= head + tail) return output
  const open = handle ? `; open output ${handle}` : ''
  return [...lines.slice(0, head), `[… ${lines.length - head - tail} lines elided${open} …]`, ...lines.slice(-tail)].join('\n')
}

// Lines offset+1 … offset+limit, then how to get the rest (`more` names the call: "read again", "open again").
export function page(lines: string[], offset: number, limit: number, more: string) {
  const shown = lines.slice(offset, offset + limit)
  const left = lines.length - offset - shown.length
  return shown.join('\n') + (left > 0 ? `\n[${left} more lines; ${more} with offset ${offset + shown.length}]` : '')
}

const render = (t: Turn, view: (s: string, id?: number) => string, max = Infinity) =>
  [`user: ${t.user}`, ...during(t.steps), ...t.tools.map(c => `[${c.name} ${clipped(c.input, max)}${c.input.length > max && t.id ? ` (open turn ${t.id})` : ''}]\n${view(c.output, c.id)}`), `assistant: ${t.reply}`].join('\n')

// An older turn: the message, one line naming each tool call with its output's handle, the reply.
const brief = (t: Turn) =>
  [`user: ${t.user}`, ...during(t.steps), ...(t.tools.length ? [`tools: ${t.tools.map(c => `${c.name} ${clipped(c.input.split('\n')[0], 60)}${c.id ? ` (output ${c.id})` : ''}`).join('; ')}`] : []), `assistant: ${t.reply}`].join('\n')

const clipped = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
// A related turn: its handle, date and session, the start of its message and of its reply (~1,100 characters at most).
export const relatedText = (r: Related) => `turn ${r.id} · ${r.date} · "${clipped(r.title, 40)}"\nuser: ${clipped(r.user, 300)}\nassistant: ${clipped(r.reply, 700)}`

export function assemble(memory: string, state: string, turns: Turn[], keep = KEEP_TURNS) {
  const recent = turns.slice(-keep)
  const older = turns.slice(Math.max(0, turns.length - keep - SUMMARY_TURNS), Math.max(0, turns.length - keep)).filter(t => t.summary)
  const parts = {
    system: SYSTEM,
    memory: `# Project memory\n${memory || '(empty)'}`,
    state: `# Task state\n${state || '(empty)'}`,
    earlier: older.map(t => `turn ${t.id}: ${t.summary}`).join('\n'),
    turns: recent.map((t, i) => (i < recent.length - 1 ? brief(t) : render(t, (s, id) => cap(s, OLD_LINES, OLD_LINES, id), OLD_INPUT))).join('\n\n'),
  }
  return { prompt: Object.values(parts).filter(Boolean).join('\n\n'), parts, kept: recent.length }
}

// Reminders when Claude lets its notes go stale (plan item E), counted from the turns' tool calls; empty when
// none is due. Task state: no update_state in the last 5 turns, or the last turn did work (3+ steps) without
// one. Project memory: still empty at the session's 3rd turn, then every 5th (not every message, which would
// push Claude to write filler just to silence it).
export const STALE_TURNS = 5
export function nudge(turns: Turn[], memory = '') {
  const updated = (t: Turn) => t.tools.some(c => c.name === 'update_state')
  const since = turns.length - 1 - turns.findLastIndex(updated)
  const last = turns.at(-1)
  const steps = last ? (last.usage?.steps ?? last.tools.length + 1) : 0
  const lines = []
  if (since >= STALE_TURNS) lines.push(`(Reminder: the task state hasn't been updated in the last ${since} turns. Update it with update_state if anything changed.)`)
  else if (last && !updated(last) && steps >= 3) lines.push(`(Reminder: the last turn did work (${steps} steps) without updating the task state. Update it with update_state.)`)
  if (!memory.trim() && turns.length >= 3 && (turns.length - 3) % 5 === 0)
    lines.push('(Reminder: the project memory is empty. If this session made decisions or learned facts that other sessions in this folder will need, save them with update_memory.)')
  return lines.join('\n')
}

// The user message a call sends: everything assembled except the frozen system prompt, then the message.
// Stable → changing, so the cache keeps working: memory, state, summaries of the turns before the last ones
// (one line added per turn), related turns (new every message), the last turns, the message, and the
// state reminder when it's due.
export function message(memory: string, state: string, turns: Turn[], line: string, related: Related[] = []) {
  const { parts } = assemble(memory, state, turns)
  const earlier = parts.earlier ? [`# Earlier in this session (open turn <id> for the whole turn)\n${parts.earlier}`] : []
  const history = related.length ? [`# Relevant history (open turn <id> for the whole turn)\n${related.map(relatedText).join('\n\n')}`] : []
  const reminder = nudge(turns, memory)
  return [parts.memory, parts.state, ...earlier, ...history, `# Last turns\n${parts.turns || '(none)'}`, `# Message\n${line}`, ...(reminder ? [reminder] : [])].join('\n\n')
}
export const relatedTokens = (related: Related[]) => (related.length ? tokens(related.map(relatedText).join('\n\n')) : 0)

// What an append-only agent would be carrying by now, besides the fixed part: every turn in full.
export const historyTokens = (turns: Turn[]) => turns.reduce((n, t) => n + (t.tokens ?? tokens(render(t, s => s))), 0)
