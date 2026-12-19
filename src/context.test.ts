import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assemble, calibrate, cap, RAW, repeats, turnTokens, historyTokens, message, nudge, relatedTokens, tokens } from './context.ts'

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
  assert.ok(prompt.includes('✓ test 5 passes\n[… 390 lines elided …]')) // the last turn in full, capped
  assert.ok(prompt.includes('user: q8\ntools: bash npm test\nassistant: a8')) // older ones on one line
  assert.equal(prompt.split('lines elided').length, 2)
  const long = assemble('', '', [{ id: 7, user: 'q', tools: [{ name: 'bash', input: 'x'.repeat(900), output: '' }], reply: 'a' }]).prompt
  assert.ok(long.includes(`[bash ${'x'.repeat(499)}… (open turn 7)]`))
  assert.ok(tokens(prompt) < historyTokens(turns) / 10)
  assert.equal(historyTokens([{ user: 'q', tools, reply: 'a', tokens: 7 }, { user: 'q', tools: [], reply: 'a' }]), 7 + tokens('user: q\nassistant: a'))
})

test('message has memory, state, last turns and the message, not the system prompt', () => {
  const m = message('- we use SQLite\n', '', [{ user: 'q', tools: [], reply: 'a' }], 'next')
  assert.ok(m.startsWith('# Project memory\n- we use SQLite'))
  assert.ok(m.includes('# Task state\n(empty)'))
  assert.ok(m.includes('user: q\nassistant: a'))
  assert.ok(m.endsWith('# Message\nnext'))
  assert.ok(!m.includes('You are Ryosanki'))
})

test('cap names the handle of a saved output', () => {
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n')
  assert.equal(cap(long, 20, 20, 9312).split('\n')[20], '[… 60 lines elided; open output 9312 …]')
})

test('relevant history goes after the task state and before the last turns', () => {
  const related = [{ id: 4821, date: '2026-12-10', title: 'make the boss level', user: 'fix the yeti timer', reply: 'x'.repeat(2000) }]
  const m = message('', '- [ ] timer', [{ user: 'q', tools: [], reply: 'a' }], 'next', related)
  const at = (s: string) => m.indexOf(s)
  assert.ok(at('# Task state') < at('# Relevant history') && at('# Relevant history') < at('# Last turns'))
  assert.ok(m.includes('turn 4821 · 2026-12-10 · "make the boss level"\nuser: fix the yeti timer\nassistant: xxx'))
  assert.ok(!m.includes('x'.repeat(700))) // the reply is cut
  assert.ok(relatedTokens(related) > 250 && relatedTokens(related) < 450) // ~1,100 characters
  assert.ok(!message('', '', [], 'next').includes('Relevant history')) // nothing relevant: no section
  assert.match(message('', '', [], 'next', [{ id: 3, date: '2026-12-14', title: 't', user: 'u', reply: 'r' }]), /background for the message, not this conversation/) // past sessions aren't "my earlier answer"
})

test('turns before the last ones go as their one-line summaries, between the state and the last turns', () => {
  const turns = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, user: `q${i + 1}`, tools: [], reply: `a${i + 1}`, summary: `did ${i + 1}` }))
  const m = message('', '', turns, 'next')
  assert.ok(m.includes('# Earlier in this session (open turn <id> for the whole turn)\nturn 7: did 7\n'))
  assert.ok(!m.includes('turn 6: did 6')) // only the 15 before the last 4
  assert.ok(m.includes('turn 21: did 21') && !m.includes('turn 22: did 22')) // the last 4 are there in full instead
  assert.ok(m.indexOf('# Task state') < m.indexOf('# Earlier') && m.indexOf('# Earlier') < m.indexOf('# Last turns'))
  assert.ok(!message('', '', turns.slice(0, 4), 'next').includes('# Earlier')) // no older turns: no section
})

test('the state nudge: after 5 turns without update_state, or a 3+ step turn without one', () => {
  const plain = { user: 'q', tools: [], reply: 'a' }
  const update = { user: 'q', tools: [{ name: 'update_state', input: '', output: 'ok' }], reply: 'a' }
  const busy = { user: 'q', tools: [{ name: 'read', input: 'a.ts', output: '' }, { name: 'edit', input: 'a.ts', output: 'edited' }], reply: 'a' } // 3 steps
  assert.equal(nudge([]), '')
  assert.equal(nudge([update, plain, plain, plain, plain]), '') // 4 turns since
  assert.match(nudge([update, plain, plain, plain, plain, plain]), /hasn't been updated in the last 5 turns/)
  assert.match(nudge([plain, plain, plain, plain, plain]), /last 5 turns/) // never updated
  assert.match(nudge([update, busy]), /the last turn did work \(3 steps\)/)
  assert.match(nudge([update, { ...plain, usage: { input: 1, cached: 0, output: 1, steps: 4 , start: 1 } }]), /\(4 steps\)/) // real step count wins
  assert.equal(nudge([{ ...busy, tools: [...busy.tools, update.tools[0]] }]), '') // updated in that turn
  assert.ok(message('', '', [update, busy], 'next').endsWith('# Message\nnext\n\n(Reminder: the last turn did work (3 steps) without updating the task state. Update it with update_state.)'))
  assert.ok(message('', '', [update], 'next').endsWith('# Message\nnext'))
})

test('the project memory nudge: empty memory at the 3rd turn, then every 5th', () => {
  const update = { user: 'q', tools: [{ name: 'update_state', input: '', output: 'ok' }], reply: 'a' }
  const turns = (n: number) => Array.from({ length: n }, () => update)
  const fires = (n: number, memory = '') => nudge(turns(n), memory).includes('project memory is empty')
  assert.deepEqual([1, 2, 3, 4, 7, 8, 13].map(n => fires(n)), [false, false, true, false, false, true, true])
  assert.equal(fires(3, '- we use SQLite'), false) // something saved: no reminder
  assert.equal(fires(3, '  \n'), true) // whitespace is empty
  // both reminders at once, one per line, after the message
  const busy = { user: 'q', tools: [{ name: 'read', input: 'a', output: '' }, { name: 'edit', input: 'a', output: '' }], reply: 'a' }
  const m = message('', '', [update, update, busy], 'next')
  assert.ok(m.endsWith('# Message\nnext\n\n(Reminder: the last turn did work (3 steps) without updating the task state. Update it with update_state.)\n(Reminder: the project memory is empty. If this session made decisions or learned facts that other sessions in this folder will need, save them with update_memory.)'))
})

test('tokens follow the measured characters per token', () => {
  calibrate(4000, 1000)
  assert.equal(tokens('x'.repeat(400)), 100)
  calibrate(1000, 1) // clamped
  assert.equal(tokens('x'.repeat(450)), 100)
  calibrate(2500, 1000)
})

test('a message sent during a turn goes to the main model with that turn, in full and in brief', () => {
  const t = { id: 3, user: 'fix the header', tools: [{ name: 'read', input: 'index.html', output: 'x', id: 9 }], reply: 'done', steps: [{ kanji: '追加', text: 'use blue', ms: 0, said: 'use blue' }] }
  const one = assemble('', '', [t]).parts.turns
  assert.ok(one.includes('user: fix the header\nuser (sent during the turn): use blue\n[read index.html]'))
  const brief = assemble('', '', [t, { user: 'q', tools: [], reply: 'a' }]).parts.turns
  assert.ok(brief.includes('user: fix the header\nuser (sent during the turn): use blue\ntools: read index.html (output 9)'))
})

test("cap never shows a helper's raw tool results, only where they are (old saved marker too)", () => {
  const out = `3 emails: a, b, c${RAW}${'secret mail body\n'.repeat(50)}`
  assert.equal(cap(out, 5, 5, 7), '3 emails: a, b, c\n[helper tool results saved: open output 7]')
  assert.doesNotMatch(cap(out), /secret/)
  assert.doesNotMatch(cap(`answer\n\n[junior tool results]\n${'secret\n'.repeat(30)}`), /secret/) // saved before the rename
})

test('turnTokens: main (with the SDK call) and helpers apart, cached share of all; older turns from main + helper', () => {
  const m = (role: string, input: number, output: number, cached = 0) => ({ role, model: 'x', input, output, cached, written: 0 })
  const t = turnTokens({ input: 0, cached: 0, output: 0, steps: 2, start: 0, models: [m('rerank', 3200, 10), m('main', 9103, 707, 4202), m('sdk', 1208, 15), m('ops', 29_752, 1158, 19_203)] })
  assert.deepEqual([t.main, t.helpers, Math.round(t.cached! * 100)], [11_033, 34_120, 52])
  const old = turnTokens({ input: 10_696, cached: 4975, output: 664, steps: 2, start: 0, helper: { input: 77_403, output: 1425, cost: 0 } })
  assert.deepEqual([old.main, old.helpers, old.cached], [11_360, 78_828, undefined]) // the helpers' cache share wasn't saved
})

test('the loop check counts the same tool, input and result in a row; a new result or other work between is progress', () => {
  const run = (output: string) => ({ name: 'bash', input: 'npm test', args: '{"command":"npm test"}', output })
  const read = { name: 'read', input: 'a.ts', args: '{"path":"a.ts"}', output: '1 failing' }
  assert.equal(repeats([run('1 failing'), run('1 failing'), run('1 failing')], run('1 failing')), 3) // stuck
  assert.equal(repeats([run('1 failing'), read, run('1 failing')], run('1 failing')), 1) // work between
  assert.equal(repeats([run('1 failing'), run('0 failing')], run('0 failing')), 1) // a new result
  // CLICK-STATUS Notes after each rebuild (2026-12-17): the same call, other work between each.
  const click = { name: 'computer', input: 'CLICK-STATUS Notes', args: '{"action":"click_status","app":"Notes"}', output: 'clicked s.0' }
  assert.equal(repeats([click, run('built'), click, run('built'), click], click), 1)
  // Three different edits of one file: the same shown input and result ("edited"), not a loop.
  const edit = (n: number) => ({ name: 'edit', input: 'Live.swift', args: `{"path":"Live.swift","old_string":"${n}"}`, output: 'edited' })
  assert.equal(repeats([edit(1), edit(2)], edit(3)), 0)
})
