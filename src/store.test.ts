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

test('episode: a session\'s place among its project\'s sessions, oldest first', async () => {
  const store = openStore(':memory:')
  store.saveTurn('a', '/p', turn('one'))
  await new Promise(r => setTimeout(r, 5)) // started_at is a timestamp
  store.saveTurn('b', '/other', turn('two'))
  store.saveTurn('c', '/p', turn('three'))
  store.saveTurn('a', '/p', turn('four')) // more turns don't change it
  const episode = (project: string, id: string) => store.sessions(project).find(r => r.id === id)?.episode
  assert.deepEqual([episode('/p', 'a'), episode('/p', 'c'), episode('/other', 'b')], [1, 2, 1])
})

test('sessions are found by the start of their id, within the project', () => {
  const store = openStore(':memory:')
  store.saveTurn('66101df6-aaaa', '/p', turn('one'))
  store.saveTurn('66101df7-bbbb', '/p', turn('two'))
  store.saveTurn('66101df8-cccc', '/other', turn('three'))
  assert.deepEqual(store.matching('/p', '66101df6'), ['66101df6-aaaa'])
  assert.deepEqual(store.matching('/p', '66101df6-aaaa'), ['66101df6-aaaa'])
  assert.equal(store.matching('/p', '66101df').length, 2) // too short: matches both
  assert.deepEqual(store.matching('/p', '66101df8'), []) // another project's
  assert.deepEqual(store.matching('/p', '%'), []) // no wildcards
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

test('turns get embedded once, newest first, and hybrid search finds by keyword or by meaning', () => {
  const store = openStore(':memory:')
  const v = (i: number) => Int8Array.from({ length: 384 }, (_, d) => (d === i ? 100 : 0)) // one direction per meaning
  store.saveTurn('a', '/p', turn('the build fails with error E1234'))
  store.saveTurn('a', '/p', turn('sign-in keeps bouncing back', 'curl -I /login'))
  store.saveTurn('b', '/other', turn('unrelated'))

  const todo = store.unembedded(10)
  assert.deepEqual(todo.map(t => t.texts.length), [2, 3, 2]) // newest first; message, reply and each tool output
  assert.equal(todo[1].texts[2], 'bash npm test\ncurl -I /login')
  for (const [i, t] of todo.entries()) store.saveVectors(t.id, t.texts.map(() => v(i)), 'test')
  store.saveVectors(todo[0].id, [v(9)], 'test') // a second writer: ignored
  assert.deepEqual(store.unembedded(10), [])

  // no shared word with turn 2, but its vector: found by meaning, shown with the start of its message
  const [byMeaning] = store.search('redirect loop', '/p', 10, v(1))
  assert.deepEqual([byMeaning.session, byMeaning.turn, byMeaning.snippet], ['a', 2, 'sign-in keeps bouncing back'])
  // an exact token still wins on keywords even when the vector points elsewhere
  assert.equal(store.search('E1234', '/p', 10, v(1))[0].turn, 1)
  assert.deepEqual(store.search('what is it?'), []) // only common words: no keyword query, no crash
  assert.equal(store.search('anything', '/other', 10, v(1))[0].session, 'b') // vectors stay within the project
})

test('sessions list newest first with size and branch; rename keeps the new name; old databases get the columns', () => {
  const store = openStore(':memory:')
  store.saveTurn('a', '/p', turn('first question', 'ab'), 'main')
  store.saveTurn('b', '/other', turn('elsewhere'))
  store.saveTurn('a', '/p', turn('second'), 'feature') // the branch is the one the session started on

  const [a] = store.sessions('/p')
  assert.deepEqual([a.id, a.title, a.branch, a.turns], ['a', 'first question', 'main', 2])
  assert.equal(a.bytes, 'first question'.length + 're: first question'.length + 'npm test'.length + 2 + 'second'.length + 're: second'.length)
  assert.deepEqual(store.sessions().map(s => s.id), ['a', 'b'])
  store.rename('b', 'Other work')
  assert.equal(store.sessions('/other')[0].title, 'Other work')
})

test('a database from before 0.0.5 opens and gets the new session columns, episodes numbered once', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync } = await import('node:fs')
  const file = `${mkdtempSync(`${(await import('node:os')).tmpdir()}/rime-`)}/old.db`
  const old = new DatabaseSync(file)
  old.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, project TEXT NOT NULL, started_at TEXT NOT NULL)')
  old.exec("INSERT INTO sessions VALUES ('x', '/p', '2026-12-10'), ('y', '/p', '2026-12-09'), ('z', '/q', '2026-12-11')")
  old.close()
  const store = openStore(file)
  for (const id of ['x', 'y', 'z']) store.saveTurn(id, id === 'z' ? '/q' : '/p', turn('hi'))
  store.saveTurn('new', '/p', turn('hi'))
  store.rename('x', 'Named')
  assert.equal(store.sessions('/p').find(r => r.id === 'x')?.title, 'Named')
  const episodes = (p: string) => Object.fromEntries(store.sessions(p).map(r => [r.id, r.episode]))
  assert.deepEqual([episodes('/p'), episodes('/q')], [{ new: 3, x: 2, y: 1 }, { z: 1 }]) // y started first
  store.close()
  openStore(file).close() // opening again: the columns exist already
})

test('episodes are stored per folder; a gap is never filled', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync } = await import('node:fs')
  const file = `${mkdtempSync(`${(await import('node:os')).tmpdir()}/rime-`)}/ep.db`
  const store = openStore(file)
  store.saveTurn('a', '/p', turn('one'))
  store.saveTurn('b', '/p', turn('two'))
  store.saveTurn('c', '/other', turn('three'))
  const other = new DatabaseSync(file) // the oldest session of /p goes away (Rime has no delete yet)
  other.exec("DELETE FROM search; DELETE FROM tool_calls; DELETE FROM turns WHERE session_id = 'a'; DELETE FROM sessions WHERE id = 'a'")
  other.close()
  store.saveTurn('d', '/p', turn('four'))
  store.saveTurn('e', '/p', turn('five'))
  assert.deepEqual(Object.fromEntries(store.sessions().map(r => [r.id, r.episode])), { b: 2, c: 1, d: 3, e: 4 })
  store.close()
})

test('steps and token counts are saved with the turn; thinking summaries are searchable', () => {
  const store = openStore(':memory:')
  const steps = [{ kanji: '思考', text: 'Checking the loader', ms: 2100, thought: 'Checking the loader\nThe parser returns null for an empty file' }, { kanji: '実行', text: 'BASH false', ms: 40, failed: true }]
  store.saveTurn('a', '/p', { ...turn('fix it'), tokens: 512, steps })
  assert.deepEqual(store.load('/p', 'a')?.turns[0], { ...turn('fix it'), tokens: 512, steps })
  assert.match(store.search('parser returns null')[0]?.snippet ?? '', /parser/)
})
