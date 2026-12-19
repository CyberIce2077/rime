import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ago, columns, matches, size, textIndex } from './picker.ts'

test('relative times and sizes read like Claude Code', () => {
  const now = Date.parse('2026-12-11T12:00:00Z')
  const at = (s: number) => new Date(now - s * 1000).toISOString()
  assert.deepEqual([2, 12, 60, 25 * 60, 7 * 3600, 86400, 2 * 86400].map(s => ago(at(s), now)), [
    'now', '12 seconds ago', '1 minute ago', '25 minutes ago', '7 hours ago', '1 day ago', '2 days ago',
  ])
  assert.deepEqual([6, 180].map(s => ago(at(s), now, true)), ['6s ago', '3m ago'])
  assert.deepEqual([512, 732979, 2097152, 1468006].map(size), ['512B', '715.8KB', '2MB', '1.4MB'])
})

test('search matches every word in the title, branch or folder', () => {
  const row = (title: string, branch: string | null, project: string) => ({ id: title, title, branch, project, updated: '', turns: 1, bytes: 1, episode: 1 })
  const rows = [row('DECISIONS.md status build', 'main', '/p/ryosanki'), row('Teams chat', 'bg', '/w/assistant')]
  assert.deepEqual(matches(rows, 'status RYOSANKI').map(r => r.id), ['DECISIONS.md status build'])
  assert.deepEqual(matches(rows, 'bg').map(r => r.id), ['Teams chat'])
  assert.equal(matches(rows, '  ').length, 2)
})

test('session details line up in columns; sizes right-aligned; a missing branch keeps the columns', () => {
  const lines = columns(
    [
      ['15 minutes ago', 'main', '3.4KB', '/p/ryosanki'],
      ['5 hours ago', '', '197B', '/p/ryosanki'],
      ['now', 'feature', '12.8MB', '/w/assistant'],
    ],
    2,
  )
  assert.deepEqual(lines, [
    '15 minutes ago · main    ·  3.4KB · /p/ryosanki',
    '5 hours ago              ·   197B · /p/ryosanki',
    'now            · feature · 12.8MB · /w/assistant',
  ])
  assert.deepEqual(columns([['now', '', '1KB', '']], 2), ['now · 1KB']) // empty columns left out
  assert.deepEqual(columns([]), [])
})

test('a click in the search box: the text index under the cell, wide characters counted as 2, past the end the end', () => {
  assert.equal(textIndex('abc', 0), 0)
  assert.equal(textIndex('abc', 1), 1)
  assert.equal(textIndex('abc', 9), 3)
  assert.equal(textIndex('霧氷x', 2), 1) // 霧 takes cells 0–1
  assert.equal(textIndex('霧氷x', 3), 1)
  assert.equal(textIndex('霧氷x', 4), 2)
})
