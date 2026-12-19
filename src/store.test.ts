import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from './context.ts'
import { GATE, hitLine, openStore } from './store.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveOld } from './home.ts'

const turn = (user: string, output = ''): Turn => ({ user, reply: `re: ${user}`, tools: output ? [{ name: 'bash', input: 'npm test', output }] : [] })

test('turns are saved per session and project; no id resumes the most recent session', () => {
  const store = openStore(':memory:')
  assert.equal(store.load('/p'), undefined)

  const one = turn('one', 'line 1\nline 2'), three = turn('three')
  store.saveTurn('a', '/p', one)
  store.saveTurn('b', '/p', turn('two'))
  store.saveTurn('a', '/p', three)
  store.saveTurn('c', '/other', turn('elsewhere'))

  // saving sets the handles: the turn's id and each tool call's
  assert.deepEqual([one.id, one.tools[0].id, three.id], [1, 1, 3])
  assert.deepEqual(store.load('/p', 'a'), { id: 'a', turns: [one, three] })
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
  const file = `${mkdtempSync(`${(await import('node:os')).tmpdir()}/ryosanki-`)}/old.db`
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
  const file = `${mkdtempSync(`${(await import('node:os')).tmpdir()}/ryosanki-`)}/ep.db`
  const store = openStore(file)
  store.saveTurn('a', '/p', turn('one'))
  store.saveTurn('b', '/p', turn('two'))
  store.saveTurn('c', '/other', turn('three'))
  const other = new DatabaseSync(file) // the oldest session of /p goes away (Ryosanki has no delete yet)
  other.exec("DELETE FROM search; DELETE FROM tool_calls; DELETE FROM turns WHERE session_id = 'a'; DELETE FROM sessions WHERE id = 'a'")
  other.close()
  store.saveTurn('d', '/p', turn('four'))
  store.saveTurn('e', '/p', turn('five'))
  assert.deepEqual(Object.fromEntries(store.sessions().map(r => [r.id, r.episode])), { b: 2, c: 1, d: 3, e: 4 })
  store.close()
})

test('steps, token counts, usage and the sizes line are saved with the turn; thinking summaries are searchable', () => {
  const store = openStore(':memory:')
  const steps = [{ kanji: '思考', text: 'Checking the loader', ms: 2100, thought: 'Checking the loader\nThe parser returns null for an empty file' }, { kanji: '実行', text: 'BASH false', ms: 40, failed: true }]
  const usage = { input: 9100, cached: 6200, output: 1200, steps: 3, start: 4800 }
  const meter: [string, string][][] = [[['SENDS', '6.7k'], ['TURNS', '1.8k (LAST 3/3)']], [['HISTORY', '30.0k']]]
  store.saveTurn('a', '/p', { ...turn('fix it'), tokens: 512, steps, usage, meter })
  assert.deepEqual(store.load('/p', 'a')?.turns[0], { ...turn('fix it'), id: 1, tokens: 512, steps, usage, meter })
  assert.match(store.search('parser returns null')[0]?.snippet ?? '', /parser/)
})

test('open: a past turn with its tool outputs capped and named, or one output in full', () => {
  const store = openStore(':memory:')
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n')
  const t = turn('run the tests', long)
  store.saveTurn('a', '/p', t)
  const whole = store.open(`turn ${t.id}`)!
  assert.match(whole, /^turn 1 · \d{4}-/)
  assert.ok(whole.includes('user: run the tests\n[bash npm test] (output 1)'))
  assert.ok(whole.includes('[… 60 lines elided; open output 1 …]'))
  assert.ok(whole.endsWith('assistant: re: run the tests'))
  assert.equal(store.open('output 1'), `[bash npm test]\n${long}`)
  assert.equal(store.open('turn 9'), undefined)
  assert.equal(store.open('file 1'), undefined)
})

test('related: this project\'s turns past the gate, minus the excluded, with message and reply', () => {
  const store = openStore(':memory:')
  const a = turn('the yeti boss fight timer resets', 'timer.js: boss timer resets on phase change')
  store.saveTurn('s', '/p', a)
  store.saveTurn('s', '/p', turn('unrelated: write the README'))
  store.saveTurn('o', '/other', turn('the yeti boss fight timer resets in another project'))
  // keyword only (no vector): bm25 alone stays under the cut, so nothing is injected
  assert.deepEqual(store.related('yeti boss timer', '/p', undefined), [])
  const cut = GATE.cut
  GATE.cut = 0
  try {
    const r = store.related('yeti boss timer', '/p', undefined)
    assert.deepEqual(r.map(x => [x.id, x.user]), [[a.id, a.user]]) // not the other project's
    assert.deepEqual(store.related('yeti boss timer', '/p', undefined, [a.id!]), [])
  } finally {
    GATE.cut = cut
  }
})

test('summaries: the session\'s turns without one, newest first; saved and loaded back', () => {
  const store = openStore(':memory:')
  const a = turn('first', 'out'), b = turn('second')
  store.saveTurn('s', '/p', a)
  store.saveTurn('s', '/p', b)
  store.saveTurn('o', '/p', turn('other session'))
  const todo = store.unsummarized('s', 10)
  assert.deepEqual(todo.map(t => t.id), [b.id, a.id])
  assert.match(todo[1].text, /^User: first\n\n\[tools: bash npm test\]\n\nAssistant \(final reply\): re: first$/)
  store.setSummary(b.id!, 'Answered the second question.')
  assert.deepEqual(store.unsummarized('s', 10).map(t => t.id), [a.id])
  // a plan from an earlier step ("I'll remove it") isn't read as the ending: the last step's text is
  store.saveTurn('f', '/p', { ...turn('fix'), reply: "The old code is still there. I'll remove it.\n\nRemoved the old code.", final: 'Removed the old code.' })
  assert.match(store.unsummarized('f', 1)[0].text, /Assistant \(final reply\): Removed the old code\.$/)
  assert.equal(store.load('/p', 's')?.turns[1].summary, 'Answered the second question.')
})

test('a message sent during a turn is searchable and in open', () => {
  const store = openStore(':memory:')
  store.saveTurn('a', '/p', { ...turn('fix the header'), steps: [{ kanji: '追加', text: 'use the teal palette', ms: 0, said: 'use the teal palette' }] })
  assert.match(store.open('turn 1') ?? '', /user \(sent during the turn\): use the teal palette/)
  assert.equal(store.search('teal palette').length, 1)
})

test('settings are kept for every project and updated in place', () => {
  const store = openStore(':memory:')
  assert.equal(store.getSetting('model'), undefined)
  store.setSetting('model', 'opus')
  store.setSetting('model', 'sonnet')
  assert.equal(store.getSetting('model'), 'sonnet')
})

test('chat: a session saved from its first command, listed by that line, replayed in order', () => {
  const store = openStore(':memory:')
  store.addChat('s1', '/p', 'main', [{ text: '\x1b[38;5;208m❯\x1b[39m /asd\n', md: false }, { text: '警告 Unknown command /asd.\n', md: false }])
  store.addChat('s1', '/p', 'main', [{ text: '**hi**\n', md: true }])
  assert.deepEqual(store.chat('s1'), [{ md: false, text: '\x1b[38;5;208m❯\x1b[39m /asd\n' }, { md: false, text: '警告 Unknown command /asd.\n' }, { md: true, text: '**hi**\n' }])
  const [row] = store.sessions('/p')
  assert.deepEqual([row.id, row.title, row.turns, row.episode], ['s1', '/asd', 0, 1]) // a command-only session shows, titled by its first line
  assert.equal(store.load('/p')?.id, 's1') // and is the one resumed
  const t: Turn = { user: 'hello', tools: [], reply: 'hi' }
  store.saveTurn('s2', '/p', t)
  assert.deepEqual(store.sessions('/p').map(r => [r.id, r.episode]), [['s2', 2], ['s1', 1]]) // a turn's session after it; episodes kept
})

test('the first start after the rename moves ~/.rime to ~/.ryosanki once: database renamed, saved paths pointed at it', () => {
  const root = mkdtempSync(join(tmpdir(), 'ryosanki-home-'))
  const [old, home] = [join(root, '.rime'), join(root, '.ryosanki')]
  mkdirSync(join(old, 'jobs'), { recursive: true })
  for (const f of ['rime.db', 'rime.db-wal', 'rime.db-shm']) writeFileSync(join(old, f), f)
  writeFileSync(join(old, 'mcp.json'), JSON.stringify({ args: ['--output-dir', `${old}/playwright`] }))
  assert.equal(moveOld(old, home), true)
  assert.ok(!existsSync(old))
  assert.deepEqual(['ryosanki.db', 'ryosanki.db-wal', 'ryosanki.db-shm'].map(f => readFileSync(join(home, f), 'utf8')), ['rime.db', 'rime.db-wal', 'rime.db-shm'])
  assert.equal(JSON.parse(readFileSync(join(home, 'mcp.json'), 'utf8')).args[1], `${home}/playwright`)
  assert.equal(moveOld(old, home), false) // once: nothing left to move
})
