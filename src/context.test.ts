import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assemble, cap, historyTokens, message, tokens } from './context.ts'

test('cap keeps short output and elides the middle of long output', () => {
  assert.equal(cap('a\nb'), 'a\nb')
  const out = cap(Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n')).split('\n')
  assert.equal(out.length, 41)
  assert.equal(out[20], '[… 60 lines elided …]')
  assert.equal(out.at(-1), 'line 99')
})

test('assemble sends memory, state and only the last turns, capped', () => {
  const output = Array.from({ length: 399 }, (_, i) => `✓ test ${i + 1} passes`).join('\n') + '\n399 passed, 1 failed'
  const tools = [{ name: 'bash', input: 'npm test', output }]
  const turns = Array.from({ length: 10 }, (_, i) => ({ user: `q${i}`, tools, reply: `a${i}` }))
  const { prompt, kept } = assemble('- we use SQLite\n', '- [ ] add search\n', turns, 4)
  assert.equal(kept, 4)
  assert.ok(prompt.includes('# Project memory\n- we use SQLite'))
  assert.ok(prompt.includes('# Task state\n- [ ] add search'))
  assert.ok(!prompt.includes('user: q5'))
  assert.ok(prompt.includes('user: q6'))
  assert.ok(prompt.includes('399 passed, 1 failed')) // the tail survives capping
  assert.ok(tokens(prompt) < historyTokens(turns) / 10)
  assert.equal(historyTokens([{ user: 'q', tools, reply: 'a', tokens: 7 }, { user: 'q', tools: [], reply: 'a' }]), 7 + tokens('user: q\nassistant: a'))
})

test('message has memory, state, last turns and the message, not the system prompt', () => {
  const m = message('- we use SQLite\n', '', [{ user: 'q', tools: [], reply: 'a' }], 'next')
  assert.ok(m.startsWith('# Project memory\n- we use SQLite'))
  assert.ok(m.includes('# Task state\n(empty)'))
  assert.ok(m.includes('user: q\nassistant: a'))
  assert.ok(m.endsWith('# Message\nnext'))
  assert.ok(!m.includes('You are Rime'))
})
