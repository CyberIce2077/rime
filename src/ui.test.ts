import { test } from 'node:test'
import assert from 'node:assert/strict'
import { suggest, wrap, type Command } from './ui.ts'

test('wrap splits by visible width and ignores ANSI codes', () => {
  assert.deepEqual(wrap('abcdefg', 3), ['abc', 'def', 'g'])
  assert.deepEqual(wrap('', 3), [''])
  assert.deepEqual(wrap('\x1b[2mabcd\x1b[22m', 2), ['\x1b[2mab', '\x1b[2mcd\x1b[22m'])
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
