import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { SOURCE, argv, callLine, build, check, key, menu, menubar, parse, press, rightClick, screenshot, stale, tree, typeText, wait } from './mac.ts'

test('argv: positionals first, options only when given', () => {
  assert.deepEqual(argv.tree('Calculator'), ['tree', 'Calculator'])
  assert.deepEqual(argv.tree('com.apple.calculator', 3), ['tree', 'com.apple.calculator', '--depth', '3'])
  assert.deepEqual(argv.rightClick('Notes', 'w0.1', 2), ['right-click', 'Notes', 'w0.1', '--timeout', '2'])
  assert.deepEqual(argv.menu('Notes', 'Standup', 'Delete'), ['menu', 'Notes', 'Standup', 'Delete'])
  assert.deepEqual(argv.screenshot('Notes', '/tmp/a.png'), ['screenshot', 'Notes', '--out', '/tmp/a.png'])
  assert.deepEqual(argv.screenshot('Notes', '/tmp/a.png', 'Settings'), ['screenshot', 'Notes', '--window', 'Settings', '--out', '/tmp/a.png'])
  assert.deepEqual(argv.clickStatus('123'), ['click-status', '123'])
})

test('parse: JSON out, the helper\'s error thrown as is, a crash with its output', () => {
  assert.deepEqual(parse({ code: 0, stdout: '{"pressed":"w0.2","waited":140}\n', stderr: '' }), { pressed: 'w0.2', waited: 140 })
  assert.throws(() => parse({ code: 1, stdout: '{"error":"no \\"Nope\\" after 1.0 s"}\n', stderr: '' }), { message: 'no "Nope" after 1.0 s' })
  assert.throws(() => parse({ code: 134, stdout: '', stderr: 'Assertion failed: (did_initialize)' }), /failed \(exit 134\): Assertion failed/)
})

test('stale: builds when the binary or its hash is missing or the source changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mac-'))
  const [src, bin] = [join(dir, 'mac.swift'), join(dir, 'ryosanki-mac')]
  writeFileSync(src, 'print("a")')
  const hash = stale(src, bin)
  assert.match(hash!, /^[0-9a-f]{64}$/)
  writeFileSync(bin, '')
  assert.equal(stale(src, bin), hash) // no hash file yet
  writeFileSync(`${bin}.sha256`, hash!)
  assert.equal(stale(src, bin), undefined)
  writeFileSync(src, 'print("b")')
  assert.notEqual(stale(src, bin), undefined)
})

test('build compiles once, then only when the source changes', { skip: process.platform !== 'darwin' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mac-'))
  const [src, bin] = [join(dir, 'mac.swift'), join(dir, 'ryosanki-mac')]
  copyFileSync(SOURCE, src)
  await build(src, bin)
  assert.equal(stale(src, bin), undefined)
  assert.deepEqual(Object.keys(JSON.parse(execFileSync(bin, ['check']).toString())), ['accessibility', 'screenRecording'])
  const t = statSync(bin).mtimeMs
  await build(src, bin)
  assert.equal(statSync(bin).mtimeMs, t) // not rebuilt
})

// The real thing, against Calculator only: RYOSANKI_MAC_GUI=1 npm test
test('Calculator: press, read, type, menu, screenshot', { skip: !process.env.RYOSANKI_MAC_GUI }, async () => {
  const perms = await check()
  assert.ok(perms.accessibility, 'Accessibility isn\'t granted')
  execFileSync('open', ['-a', 'Calculator'])
  try {
    await wait('Calculator', 'Equals', 10)
    await key('Calculator', 'escape')
    for (const b of ['1', '2', 'Add', '3', 'Equals']) await press('Calculator', b)
    assert.equal((await wait('Calculator', 'Edit field')).element.value, '15')
    await typeText('Calculator', '6*7=')
    await sleep(200)
    assert.equal((await wait('Calculator', 'Edit field')).element.value, '42')
    const t = await tree('Calculator')
    assert.ok(t.elements.some(e => e.desc === 'Equals' && e.role === 'Button'))
    assert.deepEqual((await rightClick('Calculator', 'Edit field')).items.map(i => i.title), ['Copy', 'Paste'])
    await key('Calculator', 'escape')
    await assert.rejects(menu('Calculator', 'Edit field', 'Nope'), /no item "Nope" in the menu: Copy, Paste/)
    await assert.rejects(menubar('Calculator', 'View > Nope'), /no "Nope" in: Basic, Scientific/)
    if (perms.screenRecording) {
      const png = await screenshot('Calculator')
      assert.equal(readFileSync(png).subarray(1, 4).toString(), 'PNG')
      assert.ok(statSync(png).size > 1000)
    }
  } finally {
    await key('Calculator', 'cmd+q').catch(() => execFileSync('pkill', ['-x', 'Calculator']))
  }
})

test('the step row says what the model did (R-A), and which kind of step it is', async () => {
  const { computerKanji } = await import('./ui.ts')
  const rows = [{ action: 'press', app: 'Notes', element: 'Record' }, { action: 'wait', app: 'Notes', element: 'Saved' }, { action: 'type', app: 'Notes', text: 'Test 1' }, { action: 'menu', app: 'Notes', element: 'Test 1', item: 'Show in Finder' }, { action: 'screenshot', app: 'Notes' }] as const
  assert.deepEqual(rows.map(r => `${computerKanji(callLine(r))} ${callLine(r)}`), ['操作 PRESS Notes › Record', '観測 WAIT Notes › "Saved"', '操作 TYPE Notes  "Test 1"', '操作 MENU Notes › Test 1 › Show in Finder', '撮影 SCREENSHOT Notes'])
})
