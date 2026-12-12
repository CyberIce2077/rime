// Per-call prompt assembly: system prompt + project memory + task state + last N turns.
// Older turns drop out; tool output is capped before the model sees it.

export type ToolCall = { name: string; input: string; output: string } // output is the full output
export type Image = { data: string; media: 'image/png' } // a pasted image, base64; sent with its message only
// tokens: what the turn added to the context (the message, every step's output and tool results), from
// Claude's usage; missing for turns from before real counts, which are estimated.
// steps: what the turn's steps showed (kanji, row text, time, failed, a thinking step's full summary), kept so
// a resumed session shows the same rows; never sent to the model.
export type Step = { kanji: string; text: string; ms: number; failed?: boolean; thought?: string }
export type Turn = { user: string; tools: ToolCall[]; reply: string; tokens?: number; steps?: Step[] }

// Frozen (no dates, no paths) so it stays in the prompt cache; everything that changes goes in the message.
export const SYSTEM = `You are Rime, a coding agent working in the user's terminal, in the project folder.
Each message shows you the project memory, this session's task state and only the last few turns, not the whole history. Older turns are gone from view; use recall to search them.
Keep the task state current with update_state (goal, plan, done, todo), so "what is left" can be answered from it. Put decisions and facts every session of this folder needs in the project memory with update_memory. Both replace the whole text.
Tool output is cut to its start and end; read files in pages with offset. Each bash command needs the user's approval, so prefer read for looking at files.
Be brief: the user reads your replies in a terminal.`

export const KEEP_TURNS = 4

// ponytail: chars/4 estimate, use the backend's token count once a real model is connected
export const tokens = (s: string) => Math.ceil(s.length / 4)

export function cap(output: string, head = 20, tail = 20): string {
  const lines = output.split('\n')
  if (lines.length <= head + tail) return output
  return [...lines.slice(0, head), `[… ${lines.length - head - tail} lines elided …]`, ...lines.slice(-tail)].join('\n')
}

const render = (t: Turn, view: (s: string) => string) =>
  [`user: ${t.user}`, ...t.tools.map(c => `[${c.name} ${c.input}]\n${view(c.output)}`), `assistant: ${t.reply}`].join('\n')

export function assemble(memory: string, state: string, turns: Turn[], keep = KEEP_TURNS) {
  const recent = turns.slice(-keep)
  const parts = {
    system: SYSTEM,
    memory: `# Project memory\n${memory || '(empty)'}`,
    state: `# Task state\n${state || '(empty)'}`,
    turns: recent.map(t => render(t, cap)).join('\n\n'),
  }
  return { prompt: Object.values(parts).join('\n\n'), parts, kept: recent.length }
}

// The user message a call sends: everything assembled except the frozen system prompt, then the message.
export function message(memory: string, state: string, turns: Turn[], line: string) {
  const { parts } = assemble(memory, state, turns)
  return [parts.memory, parts.state, `# Last turns\n${parts.turns || '(none)'}`, `# Message\n${line}`].join('\n\n')
}

// What an append-only agent would be carrying by now, besides the fixed part: every turn in full.
export const historyTokens = (turns: Turn[]) => turns.reduce((n, t) => n + (t.tokens ?? tokens(render(t, s => s))), 0)
