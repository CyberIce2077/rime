import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyEdits, askUser, failedAnswer, grep, inside, parsePicks, readImage, readView, replace, usedSince } from './claude.ts'
import { execFileSync } from 'node:child_process'
import { looksRead } from './mcp.ts'

test('replace needs a unique match unless replace_all', () => {
  assert.equal(replace('a b a', 'b', 'c'), 'a c a')
  assert.equal(replace('a b a', 'a', 'x', true), 'x b x')
  assert.throws(() => replace('a b a', 'a', 'x'), /occurs 2 times/)
  assert.throws(() => replace('abc', 'z', 'x'), /not found/)
  assert.equal(replace('a', 'a', '$&$&'), '$&$&') // no $ patterns
})

test('readView numbers lines, pages with offset and lists directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-'))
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
  const dir = mkdtempSync(`${tmpdir()}/ryosanki-`)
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

test('looksRead: reads run free, writes and unknown tools ask', () => {
  for (const t of ['outlook_email_search', 'teams_list_chats', 'chat_message_search', 'read_resource', 'get_issue', 'list_issues', 'read_page', 'get_page_text', 'tabs_context_mcp', 'find', 'call_log'])
    assert.equal(looksRead(t), true, t)
  for (const t of ['outlook_send_mail', 'save_issue', 'create_draft', 'list_drafts_and_delete', 'download_gmail_attachment', 'navigate', 'computer', 'javascript_tool', 'billing_dry_run', 'teams_send_chat_message', 'mark_thread_spam'])
    assert.equal(looksRead(t), false, t)
})

test("usedSince: a kept helper's call is the difference of the SDK's running totals", () => {
  const u = (i: number, o: number, r: number, w: number) => ({ inputTokens: i, outputTokens: o, cacheReadInputTokens: r, cacheCreationInputTokens: w })
  const before = { 'claude-haiku-5-5': u(1300, 900, 29_700, 3900) }
  const after = { 'claude-haiku-5-5': u(1306, 1270, 48_824, 5038) }
  assert.deepEqual(usedSince(before, after), [{ role: 'ops', model: 'claude-haiku-5-5', input: 20_268, output: 370, cached: 19_124, written: 1138 }])
  assert.deepEqual(usedSince(after, after), []) // nothing new: nothing recorded
  assert.equal(usedSince({}, before)[0].input, 34_900) // the first call: everything so far
})

test('Esc in the 質問 box: the model is told to stop, not to decide the questions itself', async () => {
  const qs = [{ question: 'A?', options: [{ label: 'x' }, { label: 'y' }] }, { question: 'B?', options: [{ label: 'x' }, { label: 'y' }] }]
  const out = await askUser(async () => [{ picked: [], cancel: true }, undefined], qs, 'MAIN')
  assert.match(out, /cancelled/)
  assert.doesNotMatch(out, /decide yourself/)
})

test('read: an image comes back as the image, shrunk to 1568 px on macOS; other files stay text', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-img-'))
  const png = join(dir, 'big.png')
  execFileSync('sips', ['-s', 'format', 'png', '-z', '2000', '3000', '/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns', '--out', png], { stdio: 'ignore' })
  const seen = readImage(png)!
  assert.equal(seen.image.mimeType, 'image/png')
  assert.match(seen.text, /^image 3000×2000, sent as 1568×1045, \d+ KB/)
  assert.ok(Buffer.from(seen.image.data, 'base64').subarray(1, 4).toString() === 'PNG')
  writeFileSync(join(dir, 'a.txt'), 'x')
  assert.equal(readImage(join(dir, 'a.txt')), undefined)
})

test('a wrong option or argument prints an error and opens nothing, like Claude Code', () => {
  const env = { ...process.env, HOME: mkdtempSync(join(tmpdir(), 'ryosanki-args-')) } // never the user's own folder: main.ts opens its database (2026-12-19: this test moved ~/.rime for real)
  const ryosanki = (...a: string[]) => { try { execFileSync('node', ['src/main.ts', ...a], { stdio: ['ignore', 'pipe', 'pipe'], env }); return 'opened' } catch (e) { return String((e as { stderr: Buffer }).stderr) } }
  assert.equal(ryosanki('--resumme'), "error: unknown option '--resumme'\n(Did you mean --resume?)\n")
  assert.equal(ryosanki('--foo'), "error: unknown option '--foo'\n")
  assert.match(ryosanki('--resume', 'abc', 'extra'), /^error: unexpected argument 'extra'/)
})

test('a helper out of steps hands back its last notes and points to its full output', () => {
  const a = failedAnswer('error_max_turns', 'Checked 12 models on VRoid Hub; Unnamed Character 4 allows use.')
  assert.match(a, /^helper failed: it used all its steps/) // still read as failed (tasks.ts, main.ts)
  assert.match(a, /Its last notes: Checked 12 models.*full output/)
  assert.equal(failedAnswer('error_during_execution', 'x'), 'helper failed: error_during_execution')
})
