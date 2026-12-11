// Per-call prompt assembly: system prompt + project memory + task state + last N turns.
// Older turns drop out; tool output is capped before the model sees it.

export type ToolCall = { name: string; input: string; output: string } // output is the full output
export type Turn = { user: string; tools: ToolCall[]; reply: string }

export const SYSTEM = `You are Rime, a coding agent. You see the project memory, the task state and the last few turns, not the whole history.
Keep the task state current with update_state: goal, plan, done, todo. Put decisions and facts every session needs in the project memory with update_memory.`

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

// What an append-only agent would send: every turn with full tool output.
export const fullHistory = (turns: Turn[]) => [SYSTEM, ...turns.map(t => render(t, s => s))].join('\n\n')
