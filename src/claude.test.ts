import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyEdits, grep, inside, parsePicks, readView, replace } from './claude.ts'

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

test('several edits apply in order, all or none', () => {
  assert.equal(applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'x b', new_string: 'y' }]), 'y c')
  assert.throws(() => applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'zzz', new_string: 'y' }]), /edit 2 of 2: old_string not found; nothing was changed/)
  assert.throws(() => applyEdits('a', [{ old_string: 'zzz', new_string: 'y' }]), /^Error: old_string not found$/)
})

test('grep finds numbered lines in a folder, skipping node_modules and dot folders, and stays inside the project', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(`${tmpdir()}/rime-`)
  mkdirSync(`${dir}/src`), mkdirSync(`${dir}/node_modules`), mkdirSync(`${dir}/.git`)
  writeFileSync(`${dir}/src/app.js`, 'const a = 1\nfunction loadPhoto() {}\n')
  writeFileSync(`${dir}/node_modules/x.js`, 'function loadPhoto() {}\n')
  writeFileSync(`${dir}/.git/y`, 'loadPhoto\n')
  assert.equal(grep(dir, 'loadphoto'), 'src/app.js:2: function loadPhoto() {}')
  assert.equal(grep(dir, 'nothing here'), 'no matches')
  writeFileSync(`${dir}/big.txt`, Array.from({ length: 150 }, () => 'hit').join('\n'))
  assert.match(grep(dir, 'hit', 'big.txt'), /big\.txt:100: hit\n\[50 more matches/)
  assert.throws(() => grep(dir, 'x', '..'), /outside the project/)
})

test('read, write and edit stay inside the project folder', () => {
  assert.equal(inside('/p/proj', 'src/a.ts'), '/p/proj/src/a.ts')
  assert.throws(() => inside('/p/proj', '../other/a.ts'), /outside the project folder/)
  assert.throws(() => inside('/p/proj', '/etc/hosts'), /outside the project folder/)
})

test('parsePicks reads the rerank model\'s array: valid, unique, at most 3', () => {
  assert.deepEqual(parsePicks('[2, 1]', 5), [1, 0])
  assert.deepEqual(parsePicks('Here: [3, 3, 9, 0, 1, 2, 4]', 5), [2, 0, 1])
  assert.deepEqual(parsePicks('[]', 5), [])
  assert.deepEqual(parsePicks('none', 5), [])
})
