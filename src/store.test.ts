import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hitLine, openStore } from './store.ts'

const turn = (user: string, output = '') => ({ user, reply: `re: ${user}`, tools: output ? [{ name: 'bash', input: 'npm test', output }] : [] })

test('turns are saved per session and project; no id resumes the most recent session', () => {
  const store = openStore(':memory:')
  assert.equal(store.load('/p'), undefined)

  store.saveTurn('a', '/p', turn('one', 'line 1\nline 2'))
  store.saveTurn('b', '/p', turn('two'))
  store.saveTurn('a', '/p', turn('three'))
  store.saveTurn('c', '/other', turn('elsewhere'))

  assert.deepEqual(store.load('/p', 'a'), { id: 'a', turns: [turn('one', 'line 1\nline 2'), turn('three')] })
  assert.equal(store.load('/p')?.id, 'a') // a's last turn is newer than b's
  assert.equal(store.load('/p', 'c'), undefined) // belongs to another project
  assert.equal(store.load('/other')?.id, 'c')
})

test('search finds messages and tool output, optionally within one project', () => {
  const store = openStore(':memory:')
  store.saveTurn('a', '/p', turn('run the tests', 'parses empty config: expected {}, got null'))
  store.saveTurn('c', '/other', turn('config again'))

  assert.deepEqual(store.search('config').map(h => h.session), ['c', 'a'])
  assert.deepEqual(store.search('config', '/p').map(h => [h.session, h.turn]), [['a', 1]])
  assert.match(store.search('null')[0].snippet, /\[null\]/)
})

test('project memory and session state are separate, and every update is kept as history', () => {
  const store = openStore(':memory:')
  assert.equal(store.getState('/p', null), '')
  store.setState('/p', null, '- we use SQLite\n')
  store.setState('/p', 'a', '- [ ] add search\n')
  store.setState('/p', 'a', '- [x] add search\n')

  assert.equal(store.getState('/p', null), '- we use SQLite\n') // memory: shared by the project
  assert.equal(store.getState('/p', 'a'), '- [x] add search\n') // newest update wins
  assert.equal(store.getState('/p', 'b'), '') // another session starts empty
  assert.equal(store.getState('/other', null), '') // another project too
})

test('search matches word forms and returns short lines with date and session title', () => {
  const store = openStore(':memory:')
  store.saveTurn('a', '/p', turn('fix the login', 'the page redirects to sign-in in a loop'))
  store.saveTurn('a', '/p', turn('still broken?'))

  const [hit] = store.search('redirect')
  assert.equal(hit.turn, 1)
  assert.equal(hitLine(hit), `${new Date().toISOString().slice(0, 10)} · "fix the login" · turn 1 · ${hit.snippet.replace(/\s+/g, ' ')}`)
  assert.match(hit.snippet, /\[redirects\]/)
  assert.ok(!hitLine({ ...hit, snippet: 'a\nb' }).includes('\n')) // always one line
  assert.equal(hitLine({ ...hit, title: 'x'.repeat(50) }).split(' · ')[1], `"${'x'.repeat(39)}…"`)
})
