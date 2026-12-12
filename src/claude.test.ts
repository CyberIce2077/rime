import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readView, replace } from './claude.ts'

test('replace needs a unique match unless replace_all', () => {
  assert.equal(replace('a b a', 'b', 'c'), 'a c a')
  assert.equal(replace('a b a', 'a', 'x', true), 'x b x')
  assert.throws(() => replace('a b a', 'a', 'x'), /occurs 2 times/)
  assert.throws(() => replace('abc', 'z', 'x'), /not found/)
  assert.equal(replace('a', 'a', '$&$&'), '$&$&') // no $ patterns
})

test('readView numbers lines, pages with offset and lists directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rime-'))
  writeFileSync(join(dir, 'f.txt'), 'one\ntwo\nthree')
  mkdirSync(join(dir, 'sub'))
  assert.equal(readView(join(dir, 'f.txt'), 1, 1), '     2\ttwo\n[1 more lines; read again with offset 2]')
  assert.equal(readView(dir), 'f.txt\nsub/')
})
