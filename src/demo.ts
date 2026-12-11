// Demo backend for 0.0.1: canned replies, no model. Swapped for Claude and the local model later.
import type { ToolCall } from './context.ts'

export type Reply = { tools: ToolCall[]; reply: string; state?: string }

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n')

export function demoReply(input: string, state: string): Reply {
  const q = input.toLowerCase()

  const note = input.match(/^(remember|note|decide)\b:?\s*(.+)/i)
  if (note) {
    return {
      tools: [{ name: 'update_state', input: note[2], output: 'ok' }],
      state: `${state}- ${note[2]}\n`,
      reply: 'Saved to the state file. It goes into every prompt, so this survives after the old turns drop out.',
    }
  }

  if (/\btests?\b/.test(q)) {
    const output = lines(399, i => `✓ test ${i} passes`) + '\n✗ parses empty config: expected {}, got null\n399 passed, 1 failed'
    return {
      tools: [{ name: 'bash', input: 'npm test', output }],
      reply: 'The run printed 401 lines; I only see the first and last 20. One failure: parsing an empty config returns null instead of {}. (Demo reply: a real model would fix it next.)',
    }
  }

  if (/\b(read|open|show)\b/.test(q)) {
    const output = lines(300, i => `export const option${i} = ${i}`)
    return {
      tools: [{ name: 'read', input: 'src/config.ts', output }],
      reply: 'Read src/config.ts (300 lines). I see the head and tail; Rime keeps the full file in case I need the middle.',
    }
  }

  return {
    tools: [],
    reply: 'Demo mode: no model is connected yet. Try "run the tests", "read the config" or "remember we use SQLite", then /prompt to see exactly what would be sent.',
  }
}
