import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bar, cells, suggest, wrap, type Command } from './ui.ts'

test('wrap splits by visible width and ignores ANSI codes', () => {
  assert.deepEqual(wrap('abcdefg', 3), ['abc', 'def', 'g'])
  assert.deepEqual(wrap('', 3), [''])
  assert.deepEqual(wrap('\x1b[2mabcd\x1b[22m', 2), ['\x1b[2mab', '\x1b[2mcd\x1b[22m'])
})

test('wide characters take 2 cells and never split across rows', () => {
  assert.equal(cells('a霧氷\x1b[2m😀'), 7)
  assert.deepEqual(wrap('a霧氷', 4), ['a霧', '氷'])
  assert.deepEqual(wrap('霧😀b', 2), ['霧', '😀', 'b'])
  assert.deepEqual(wrap('霧', 1), ['霧']) // too narrow: overflows rather than looping
})

const commands: Command[] = ['/help', '/prompt', '/state', '/exit'].map(name => ({ name, desc: '', run() {} }))
const names = (input: string) => suggest(input, commands).map(c => c.name)

test('"/" suggests commands by prefix, only while typing a single /word', () => {
  assert.deepEqual(names('/'), ['/help', '/prompt', '/state', '/exit'])
  assert.deepEqual(names('/st'), ['/state'])
  assert.deepEqual(names('/nope'), [])
  assert.deepEqual(names('/state x'), [])
  assert.deepEqual(names('hello /st'), [])
})

test('bar fills its share of cells, clamped to 0–1', () => {
  assert.equal(bar(0.25), '▰▰▱▱▱▱▱▱') // plain: tests don't run in a colour terminal
  assert.equal(bar(2, 4), '▰▰▰▰')
  assert.equal(bar(-1, 3), '▱▱▱')
})
