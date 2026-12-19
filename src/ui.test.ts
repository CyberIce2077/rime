import { test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import assert from 'node:assert/strict'
import { bar, boxRows, cells, clock, expand, headline, highlight, historyLabel, jobBadge, kn, marked, mcpMark, revealed, unmarked, redrawStats, runtime, stats, inputSpan, jumpLabel, lineAt, lineMove, markdown, missingBlanks, numeral, pill, printable, renderMarkdown, requestRows, selectedText, settler, stepRow, suggest, took, type Command, wordAt, wordEnd, wordStart, wordWrap, workBlock, wrap } from './ui.ts'
import type { Activity } from './claude.ts'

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
  assert.deepEqual([1, 3, 10, 12, 20, 26, 100, 101, 999, 1000, 0].map(numeral), ['壱', '参', '拾', '拾弐', '弐拾', '弐拾陸', '百', '百壱', '玖百玖拾玖', '1000', '零']) // 0: Ryosanki's own step before the main model's (第零段)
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

test('a long or multi-line paste becomes a placeholder; the full text is sent', () => {
  assert.equal(pill(1, 'short'), undefined)
  assert.equal(pill(2, 'a\nb\nc'), '[Pasted text #2 +2 lines]')
  assert.equal(pill(3, 'x'.repeat(801)), '[Pasted text #3]')
  const pastes = new Map([[2, 'a\nb\nc']])
  assert.equal(expand('see [Pasted text #2 +2 lines] and [Pasted text #9]', pastes), 'see a\nb\nc and [Pasted text #9]')
})

test('Alt+Backspace deletes the word before the cursor, or a whole placeholder', () => {
  assert.equal(wordStart('git commit  ', 12), 4)
  assert.equal(wordStart('git commit', 10), 4)
  assert.equal(wordStart('git commit', 3), 0)
  assert.equal(wordStart('fix [Pasted text #1 +70 lines]', 30), 4)
  assert.equal(wordEnd('git commit -m', 0), 3)
  assert.equal(wordEnd('git commit -m', 3), 10)
  assert.equal(wordEnd('git', 3), 3)
  assert.equal(wordEnd('fix [Pasted text #1 +70 lines] now', 3), 30)
})

test('a selection in the input box maps to the text under it', () => {
  // "❯ hello world" in one row: cells 2–6 are "hello"
  assert.deepEqual(inputSpan('hello world', 80, { row: 0, col: 2 }, { row: 0, col: 6 }), [0, 5])
  assert.deepEqual(inputSpan('hello world', 80, { row: 0, col: 8 }, { row: 0, col: 3 }), [1, 7]) // dragged backwards
  // wrapped at 6 cells: row 0 "❯ abcd", row 1 "efgh"; to the end of row 0 (Infinity) and into row 1
  assert.deepEqual(inputSpan('abcdefgh', 6, { row: 0, col: 4 }, { row: 0, col: Infinity }), [2, 4])
  assert.deepEqual(inputSpan('abcdefgh', 6, { row: 0, col: 5 }, { row: 1, col: 1 }), [3, 6])
  assert.deepEqual(inputSpan('漢字', 80, { row: 0, col: 3 }, { row: 0, col: 3 }), [0, 1]) // wide chars: 2 cells each
})

test('multi-line input: later lines indented, selections across lines', () => {
  assert.deepEqual(boxRows('ab\ncd', 80), ['❯ ab', '  cd'])
  assert.deepEqual(boxRows('abcdefgh\nx', 6), ['❯ abcd', 'efgh', '  x'])
  // "❯ ab" / "  cd": from b (row 0, cell 3) to c (row 1, cell 2) takes "b\nc"
  assert.deepEqual(inputSpan('ab\ncd', 80, { row: 0, col: 3 }, { row: 1, col: 2 }), [1, 4])
  assert.deepEqual(inputSpan('ab\ncd', 80, { row: 1, col: 0 }, { row: 1, col: Infinity }), [3, 5]) // the whole second line
})

test('↑/↓ move between lines of multi-line input, at the same column', () => {
  assert.equal(lineMove('ab\ncd', 4, -1), 1) // c|d → a|b
  assert.equal(lineMove('ab\ncd', 1, 1), 4)
  assert.equal(lineMove('abcdef\nx', 8, -1), 1) // x| → a|bcdef
  assert.equal(lineMove('x\nabcdef', 6, -1), 1) // past the end of a shorter line: its end
  assert.equal(lineMove('\nx', 2, -1), 0)
  assert.equal(lineMove('ab', 1, -1), undefined) // first line: history
  assert.equal(lineMove('ab\ncd', 4, 1), undefined) // last line: history
})


test('steps: a finished step is one row that fits, the live step a block with its thinking', () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
  assert.equal(took(2140), '2.1 s')
  assert.equal(took(65_000), '1m 05s')
  assert.equal(headline('**Checking the loader**\n\nI will read it.'), 'Checking the loader')
  const row = plain(stepRow(1, '思考', 'Checking how the config loader treats an empty file before changing it', 2140, 60))
  assert.equal(cells(row), 60)
  assert.ok(row.startsWith('✓ 第壱段 思考 Checking') && row.includes('…') && row.endsWith(' 2.1 s'))
  assert.ok(plain(stepRow(3, '実行', 'BASH false', 100, 60, true)).startsWith('✗ 第参段 実行 BASH false'))
  const since = 1000
  const thinking = workBlock({ phase: 'thinking', thought: '**Plan**\none\ntwo\nthree', since, step: 1, out: 1200 }, 4, 80, since + 1800).map(plain)
  assert.deepEqual(thinking, ['◢ 第肆段 思考中 THINKING  00:01.80 · 1.2k tokens', '  one', '  two', '  three'])
  assert.deepEqual(workBlock({ phase: 'running', tool: 'bash', detail: 'npm test', since, step: 2, out: 10 }, 5, 80, since + 3210).map(plain), ['◤ 第伍段 実行中 BASH npm test  00:03.21 · 10 tokens'])
  assert.deepEqual(workBlock({ phase: 'writing', since, step: 2, out: 10 }, 5, 80), [])
})

test('wordWrap breaks between words, cuts only words longer than a row', () => {
  assert.deepEqual(wordWrap('order them by the Greek alphabet. Alpha comes first', 20), ['order them by the', 'Greek alphabet.', 'Alpha comes first'])
  assert.deepEqual(wordWrap('a abcdefghij b', 4), ['a', 'abcd', 'efgh', 'ij b'])
})

test('jump to bottom: 最下部 while scrolled up, a 受信 count when new lines arrive below', () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
  assert.equal(plain(jumpLabel(0)), '最下部 JUMP TO BOTTOM (CLICK) ↓')
  assert.equal(plain(jumpLabel(1)), ' 受信  1 NEW LINE JUMP TO BOTTOM (CLICK) ↓')
  assert.equal(plain(jumpLabel(12)), ' 受信  12 NEW LINES JUMP TO BOTTOM (CLICK) ↓')
})

test('markdown (M4): bold, code chips, panel headings, code blocks behind a gutter; fences hidden', () => {
  const plain = (s: string | null) => (s ?? '∅').replace(/\x1b\[[0-9;]*m/g, '')
  const md = markdown()
  assert.equal(plain(md.line('1. **Snowflake game (`index.html`):** a yeti')), '1. Snowflake game (`index.html`): a yeti') // no colours in tests: backticks stay
  assert.equal(plain(md.line('## Boss level')), '▍BOSS LEVEL')
  assert.equal(md.line('```js'), null)
  assert.equal(plain(md.peek('open **x**')), '  │ open **x**') // inside a block: as written
  assert.equal(plain(md.line('open **x**')), '  │ open **x**')
  assert.equal(md.line('```'), null)
  assert.equal(plain(md.line('done **now**')), 'done now')
  assert.equal(plain(renderMarkdown('# Hi\n```\na\n```\nb')), '▍HI\n  │ a\nb')
  assert.equal(plain(historyLabel(9, 12)), '履歴 HISTORY 9/12 (↑↓)')
})

test('a multi-line request is split at newlines, tabs made spaces, and capped with its end kept', () => {
  const plain = (rows: string[]) => rows.map(r => stripVTControlCharacters(r))
  const cmd = "cd /tmp && python3 - <<'EOF'\nprint(1)\n\tprint(2)\nEOF\nsleep 20"
  assert.deepEqual(plain(requestRows('bash', cmd, 80, 10)), ["BASH  cd /tmp && python3 - <<'EOF'", 'print(1)', '  print(2)', 'EOF', 'sleep 20'])
  assert.ok(requestRows('bash', cmd, 80, 10).every(r => !r.includes('\n') && !r.includes('\t')))
  const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
  assert.deepEqual(plain(requestRows('bash', long, 80, 6)), ['BASH  line 0', 'line 1', 'line 2', 'line 3', 'line 4', '[FULL TEXT ABOVE ↑ · 30 LINES]']) // the rest is printed above the box
})

test('wrap turns tabs into two spaces and drops carriage returns', () => {
  assert.deepEqual(wrap('\tfunc main() {\r', 80), ['  func main() {'])
  assert.deepEqual(wrap('ab\tcd', 3), ['ab ', ' cd']) // the tab counts as the 2 cells it now takes
})

test('missingBlanks: rows end with at least two blank ones', () => {
  assert.equal(missingBlanks(['reply', 'IN:1k']), 2)
  assert.equal(missingBlanks(['reply', 'IN:1k', '']), 1) // after a reply or a resumed transcript
  assert.equal(missingBlanks(['reply', '', '\x1b[0m ']), 0) // styled blanks count as blank
  assert.equal(missingBlanks(['', '', '', '']), 0)
  assert.equal(missingBlanks([]), 2)
})

test('the step row switches phase only once the new phase lasts 150 ms', () => {
  const s = settler()
  const a = (phase: Activity['phase'], tool?: string, thought?: string): Activity => ({ phase, tool, thought, since: 0, step: 1, out: 0 })
  s.set(a('thinking'), 1, 0)
  assert.equal(s.get(100).a, undefined) // still connecting
  assert.equal(s.get(150).a?.phase, 'thinking')
  s.set(a('thinking', undefined, 'more'), 1, 160)
  assert.equal(s.get(160).a?.thought, 'more') // same phase: at once
  s.set(a('writing'), 1, 200)
  s.set(a('calling', 'bash'), 1, 210)
  s.set(a('running', 'bash'), 1, 220)
  assert.equal(s.get(300).a?.phase, 'thinking') // the flips never show
  assert.equal(s.get(370).a?.phase, 'running')
})

test('printable: text keys type, Backspace (DEL) and control keys don\'t', () => {
  assert.equal(printable('a', {}), true)
  assert.equal(printable('霧', {}), true)
  assert.equal(printable('\x7f', { name: 'backspace' }), false)
  assert.equal(printable('\x01', { ctrl: true }), false)
  assert.equal(printable('b', { meta: true }), false)
  assert.equal(printable(undefined, { name: 'up' }), false)
})

test('jobs panel: running times and badges that line up in the list', () => {
  assert.deepEqual([runtime(19_400), runtime(252_000), runtime(2_280_000), runtime(3_780_000)], ['19s', '4m 12s', '38m 00s', '1h 03m'])
  for (const s of ['run', 'ok', 'fail', 'stop', 'wait'] as const) assert.equal(cells(jobBadge(s)), 8)
  assert.equal(stripVTControlCharacters(jobBadge('run', true)), ' 実行中 RUNNING ')
})

test('token counts read as k, then M', () => {
  assert.deepEqual([kn(950), kn(12_100), kn(999_949), kn(999_950), kn(4_108_800)], ['950', '12.1k', '999.9k', '1.0M', '4.1M'])
})

test('a resumed session draws the line under each reply again from its numbers, matched to its turn', () => {
  const plain = stripVTControlCharacters
  const usage = (main: number, helper: number, summary: number) => ({ input: main, cached: 0, output: 0, steps: 1, start: 0, ms: 573_000, models: [{ role: 'main', model: 'm', input: main, output: 0, cached: main * 0.95, written: 0 }, { role: 'explore', model: 'h', input: helper, output: 0, cached: 0, written: 0 }, { role: 'summary', model: 'h', input: summary, output: 0, cached: 0, written: 0 }] })
  const big = { user: 'a', tools: [], reply: '', usage: usage(4_108_800, 138_300, 11_000) }
  const small = { user: 'b', tools: [], reply: '', usage: usage(9_500, 0, 900) }
  assert.equal(plain(stats(big)), 'MAIN:4.1M  HELPERS:138.3k  CACHED:92%  TIME:9m 33s\n\n') // the summary (after the reply) isn't on the line
  const saved = 'done\n\nMAIN:4108.8k  HELPERS:138.3k  CACHED:95%  TIME:9m 33s\n\nnext\n\nMAIN:7.0k  HELPERS:0\n\nMAIN:9.5k  HELPERS:0  CACHED:95%  TIME:9m 33s'
  const out = plain(redrawStats(saved, [big, small])).split('\n')
  assert.equal(out[2], 'MAIN:4.1M  HELPERS:138.3k  CACHED:92%  TIME:9m 33s')
  assert.equal(out[0], 'done')
  assert.equal(out[6], 'MAIN:7.0k  HELPERS:0') // no turn with that MAIN: left as saved
  assert.equal(out[8], 'MAIN:9.5k  HELPERS:0  CACHED:95%  TIME:9m 33s')
})

test('/mcp marks show the connection, not just on/off', () => {
  const row = (state: 'connected' | 'needs-auth' | 'failed' | 'off') => ({ section: '', name: 's', key: 's', cols: '', on: state !== 'off', tools: [], state })
  assert.deepEqual((['connected', 'needs-auth', 'failed', 'off'] as const).map(s => stripVTControlCharacters(mcpMark(row(s)))), ['✓', '△', '✗', '○'])
})

test('a pasted text rides hidden after its placeholder: drawn as the placeholder, revealed in its place', () => {
  const line = marked('see [Pasted text #2 +1 lines] and [Pasted text #3]', new Map([[2, 'one\ntwo']]))
  assert.equal(unmarked(line), 'see [Pasted text #2 +1 lines] and [Pasted text #3]') // #3 isn't known: stays as it is
  assert.equal(stripVTControlCharacters(revealed(line)), 'see one\n  two and [Pasted text #3]')
})

test('input filled to the edge: a blank row under it holds the cursor, not the rule below the box', () => {
  assert.deepEqual(boxRows('abc', 5), ['❯ abc', ''])
  assert.deepEqual(boxRows('ab', 5), ['❯ ab'])
})
