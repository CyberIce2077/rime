import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bar, cells, clock, highlight, lineAt, numeral, selectedText, suggest, wordAt, wrap, type Command } from './ui.ts'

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

test('selection in EVA-02 red: the row\'s own colours are left out inside it and restored after', () => {
  assert.equal(highlight('\x1b[2mab\x1b[38;5;208mcd\x1b[39m', 1, 3, true), '\x1b[2ma\x1b[0;48;5;160;30mbc\x1b[0m\x1b[2m\x1b[38;5;208md\x1b[39m')
})

test('timer and formal numerals', () => {
  assert.deepEqual([0, 3420, 61009, 3600000].map(clock), ['00:00.00', '00:03.42', '01:01.00', '60:00.00'])
  assert.deepEqual([1, 3, 10, 12, 20, 26, 100, 101, 999, 1000, 0].map(numeral), ['壱', '参', '拾', '拾弐', '弐拾', '弐拾陸', '百', '百壱', '玖百玖拾玖', '1000', '0'])
})

test('selection: reverse video on the selected cells, text joined like a terminal copies it', () => {
  assert.equal(highlight('\x1b[2mabcd\x1b[22m', 1, 3), '\x1b[2ma\x1b[7mbc\x1b[27md\x1b[22m')
  assert.equal(highlight('ab', 1, Infinity), 'a\x1b[7mb\x1b[27m')
  assert.equal(highlight('霧氷x', 2, 4), '霧\x1b[7m氷\x1b[27mx') // wide characters: 2 cells each
  const rows = ['\x1b[2m❯\x1b[22m hello wor', 'ld  ', 'next line ']
  const cont = [false, true, false] // row 1 wraps row 0
  assert.equal(selectedText(rows, cont, { row: 0, col: 2 }, { row: 2, col: 3 }), 'hello world\nnext')
  assert.equal(selectedText(rows, cont, { row: 2, col: 3 }, { row: 0, col: 2 }), 'hello world\nnext') // dragged upwards
  assert.equal(selectedText(rows, cont, { row: 1, col: Infinity }, { row: 2, col: 99 }), '\nnext line')
})

test('double-click selects a word (across a wrap), triple-click the whole line', () => {
  const rows = ['\x1b[2m⏺\x1b[22m READ src/con', 'fig.ts now', 'next']
  const cont = [false, true, false]
  const word = (row: number, col: number) => {
    const w = wordAt(rows, cont, { row, col })
    return w && selectedText(rows, cont, w.a, w.b)
  }
  assert.equal(word(0, 9), 'src/config.ts') // a path split by the wrap stays whole
  assert.equal(word(1, 2), 'src/config.ts')
  assert.equal(word(0, 2), 'READ')
  assert.equal(word(0, 0), '⏺') // not a word character: on its own
  assert.equal(word(1, 50), undefined) // past the end of the row
  assert.deepEqual(wordAt(['a霧氷 b'], [false], { row: 0, col: 2 }), { a: { row: 0, col: 0 }, b: { row: 0, col: 4 } })
  const line = lineAt(cont, 1)
  assert.equal(selectedText(rows, cont, line.a, line.b), '⏺ READ src/config.ts now')
  assert.deepEqual(lineAt(cont, 2), { a: { row: 2, col: 0 }, b: { row: 2, col: Infinity } })
})
