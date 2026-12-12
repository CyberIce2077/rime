// Full-screen terminal UI like Claude Code's: the alternate screen (so exiting restores the terminal
// exactly as it was), the conversation on top, the input pinned to the bottom, the mouse wheel scrolling
// the conversation, mouse selection that copies on release, and "/" opening a command menu above the input.
import { execFileSync } from 'node:child_process'
import { createInterface, emitKeypressEvents } from 'node:readline'
import { PassThrough } from 'node:stream'
import { stripVTControlCharacters, styleText } from 'node:util'

export type Command = { name: string; desc: string; run: () => void | Promise<void> }
type Key = { name?: string; ctrl?: boolean; meta?: boolean }

// Palette (docs/DESIGN.md): orange for structure and what's selected, dim orange for rules, colour fills
// for states. 256-colour codes work in every terminal; plain text with NO_COLOR or without a colour terminal.
const colors = process.stdout.hasColors?.(256) ?? false
const fg = (n: number) => (s: string) => (colors ? `\x1b[38;5;${n}m${s}\x1b[39m` : s)
export const orange = fg(208)
export const orangeDim = fg(94)
// State colours as text, the same as the fills: blue = working, green = ready, red = error.
export const blue = fg(74)
export const green = fg(78)
export const red = fg(196)
export const eva02 = fg(160) // EVA-02 red as text: the sync rate, the response timer, the active picker box
// A filled badge: bold text (black unless given) on a colour, like the panels' state fills.
const fill = (n: number, text = '30') => (s: string) => (colors ? `\x1b[48;5;${n};${text};1m${s}\x1b[22;39;49m` : s)
export const onBlue = fill(74)
export const alert = fill(196, '38;5;231') // white on red: the 警告 (warning) badge on errors

// KEY:VALUE readouts like the panels' CODE:263 / FILE:MAGI_SYS: orange keys, dim values, two spaces apart.
export const telemetry = (pairs: [string, string | number][]) => pairs.map(([key, value]) => orange(`${key}:`) + styleText('dim', `${value}`)).join('  ')
export const onRed = fill(160) // EVA-02 red: the logo
export const eye = fill(160, '38;5;78') // green on red: EVA-02's eyes in the logo

// A meter like the panels' progress bar: coloured cells (orange unless given) for the fraction, dim orange
// for the rest.
export const bar = (fraction: number, n = 8, color = orange) => {
  const on = Math.round(Math.min(1, Math.max(0, fraction)) * n)
  return color('▰'.repeat(on)) + orangeDim('▱'.repeat(n - on))
}

// "00:03.42": minutes, seconds, hundredths, like EVA's internal-power countdown (this one counts up).
export const clock = (ms: number) => {
  const cs = Math.floor(ms / 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(cs / 6000))}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`
}

// Formal kanji numerals, as in the episode titles: 1 → 壱, 3 → 参, 12 → 拾弐, 26 → 弐拾陸. Digits past 999.
export function numeral(n: number) {
  if (n < 1 || n > 999 || !Number.isInteger(n)) return String(n)
  const d = ['', '壱', '弐', '参', '肆', '伍', '陸', '漆', '捌', '玖']
  const h = Math.floor(n / 100)
  const t = Math.floor(n / 10) % 10
  return (h ? (h > 1 ? d[h] : '') + '百' : '') + (t ? (t > 1 ? d[t] : '') + '拾' : '') + d[n % 10]
}

// SGR mouse report: button;column;row, M = press or drag, m = release. Button 0 = left, +32 = dragging,
// 64/65 = wheel up/down; Shift/Alt/Ctrl add 4/8/16.
const MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g
const WHEEL = 1 // rows per wheel event; terminals already send one event per line scrolled

// Commands matching what's typed, while the input is a single "/word".
export const suggest = (input: string, commands: Command[]) =>
  /^\/\S*$/.test(input) ? commands.filter(c => c.name.startsWith(input)) : []

// East Asian wide and fullwidth characters (kanji, kana, hangul) and most emoji take 2 terminal cells.
// ponytail: main ranges only, not the full Unicode width table; add ranges when something misaligns
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u
const width1 = (ch: string) => (WIDE.test(ch) ? 2 : 1)
// Terminal cells a string takes on screen.
export const cells = (s: string) => [...stripVTControlCharacters(s)].reduce((n, ch) => n + width1(ch), 0)

// Split a line into rows of w terminal cells; ANSI style codes don't count, wide characters count 2.
// ponytail: splits mid-word; word wrap when it bothers
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/y
export function wrap(line: string, w: number): string[] {
  const rows: string[] = []
  let row = ''
  let style = '' // codes seen so far, re-applied on each new row (rows are reset at their end)
  let visible = 0
  for (let i = 0; i < line.length; ) {
    ANSI.lastIndex = i
    const m = ANSI.exec(line)
    if (m) {
      row += m[0]
      style += m[0]
      i += m[0].length
      continue
    }
    const ch = String.fromCodePoint(line.codePointAt(i)!)
    const n = width1(ch)
    if (visible && visible + n > w) {
      rows.push(row)
      row = style
      visible = 0
    }
    row += ch
    i += ch.length
    visible += n
  }
  rows.push(row)
  return rows
}

// A selection point: row in the rendered rows (conversation, then the rows below it), 0-based cell column.
export type Point = { row: number; col: number }
const ordered = (a: Point, b: Point) => (a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a])

// Cells [from, to) of a styled row marked as selected: black on EVA-02 red, the row's own colours left out
// inside the selection and restored after it. Without colours: reverse video, as terminals do.
export function highlight(row: string, from: number, to: number, red = colors) {
  const [start, end] = red ? ['\x1b[0;48;5;160;30m', '\x1b[0m'] : ['\x1b[7m', '\x1b[27m']
  let text = ''
  let style = '' // the row's codes so far, replayed after the selection
  let cell = 0
  let on = false
  for (let i = 0; i < row.length; ) {
    ANSI.lastIndex = i
    const m = ANSI.exec(row)
    if (m) {
      style += m[0]
      if (!on || !red) text += m[0]
      i += m[0].length
      continue
    }
    const ch = String.fromCodePoint(row.codePointAt(i)!)
    if (!on && cell >= from && cell < to) (text += start), (on = true)
    if (on && cell >= to) (text += end + (red ? style : '')), (on = false)
    text += ch
    i += ch.length
    cell += width1(ch)
  }
  return on ? text + end + (red ? style : '') : text
}

// The text between two points, like a terminal copies it: rows that are wraps of one line join without a
// newline (cont[i]: row i continues row i - 1), trailing spaces dropped.
export function selectedText(rows: string[], cont: boolean[], a: Point, b: Point) {
  ;[a, b] = ordered(a, b)
  let text = ''
  for (let i = a.row; i <= b.row; i++) {
    const from = i === a.row ? a.col : 0
    const to = i === b.row ? b.col + 1 : Infinity
    if (i > a.row && !cont[i]) text += '\n'
    let cell = 0
    for (const ch of stripVTControlCharacters(rows[i] ?? '')) {
      if (cell >= from && cell < to) text += ch
      cell += width1(ch)
    }
  }
  return text.split('\n').map(l => l.trimEnd()).join('\n')
}

// The rows of the line that row is part of (a line wrapped over several rows is one line).
function lineRows(cont: boolean[], row: number) {
  let s = row
  let e = row
  while (s > 0 && cont[s]) s--
  while (cont[e + 1]) e++
  return [s, e]
}

// Triple-click: the whole line, every row it wraps over.
export const lineAt = (cont: boolean[], row: number) => {
  const [s, e] = lineRows(cont, row)
  return { a: { row: s, col: 0 }, b: { row: e, col: Infinity } }
}

// Double-click: the word under p, also across a wrap. Words are letters, digits and _ - . / ~ (paths and
// file names stay whole); any other character is selected on its own.
const WORD = /[\p{L}\p{N}_\-./~]/u
export function wordAt(rows: string[], cont: boolean[], p: Point) {
  const [s, e] = lineRows(cont, p.row)
  const chars: { ch: string; row: number; at: number }[] = []
  for (let r = s; r <= e; r++) {
    let cell = 0
    for (const ch of stripVTControlCharacters(rows[r] ?? '')) chars.push({ ch, row: r, at: cell }), (cell += width1(ch))
  }
  const i = chars.findIndex(c => c.row === p.row && p.col >= c.at && p.col < c.at + width1(c.ch))
  if (i < 0) return
  let a = i
  let b = i
  if (WORD.test(chars[i].ch)) {
    while (a > 0 && WORD.test(chars[a - 1].ch)) a--
    while (b < chars.length - 1 && WORD.test(chars[b + 1].ch)) b++
  }
  return { a: { row: chars[a].row, col: chars[a].at }, b: { row: chars[b].row, col: chars[b].at + width1(chars[b].ch) - 1 } }
}

// To the system clipboard: pbcopy on macOS, else OSC 52 (the terminal sets it; also works over SSH).
function copy(text: string) {
  if (process.platform === 'darwin')
    try {
      return void execFileSync('pbcopy', { input: text, stdio: ['pipe', 'ignore', 'ignore'] })
    } catch {}
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
}

// Typed input to the keypress parser. A lone Esc byte is the Esc key (terminals send sequences like the
// arrows in one read), so it's emitted now: readline would wait 500 ms for a sequence that never comes.
export const feed = (keys: PassThrough, s: string) =>
  s === '\x1b' ? void keys.emit('keypress', s, { name: 'escape', sequence: s }) : void keys.write(s)

// How a sent message shows in the conversation.
export const echo = (line: string) => `${orange('❯')} ${line}\n\n` // the same prompt as the input

// `farewell` is printed in the restored terminal on exit (e.g. how to resume the session).
export function startUI(commands: Command[], onSubmit: (line: string) => Promise<void>, farewell: () => string) {
  const out = process.stdout
  const tty = process.stdin.isTTY && out.isTTY
  if (!tty) {
    // Piped input: plain line loop, no screen (used for scripted runs). The header is printed once.
    let printed = false
    const printOnce = (text: string) => void (printed || ((printed = true), out.write(text)))
    process.on('exit', () => out.write(farewell()))
    ;(async () => {
      for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await onSubmit(line.trim())
      process.exit(0) // input ended: exit now, not when the embedder child goes idle
    })()
    return { write: (text: string) => void out.write(text), status: (_: string) => {}, corner: (_: string) => {}, header: printOnce, close: () => process.exit(0) }
  }

  let header: string[] = [] // lines above the conversation, redrawn when they change (the session id appears)
  const lines: string[] = [] // finished output lines; ponytail: whole history in memory, rewrapped on every render
  let pending = '' // streamed output without its newline yet
  let input = ''
  let cursor = 0
  let selected = 0
  let scroll = 0 // rows scrolled up from the bottom
  let busy = false
  let busySince = 0 // when the reply started: the timer in the hint line
  let ticker: NodeJS.Timeout | undefined
  let status = '' // what runs in the background (the search model), after the hint; coloured by the caller
  let statusTimer: NodeJS.Timeout | undefined
  let corner = '' // right-aligned above the input, where Claude Code shows the effort (the context meter)
  let notice = '' // shown in the corner's place for a few seconds, e.g. "copied 12 chars to clipboard"
  let noticeTimer: NodeJS.Timeout | undefined
  let sel: { a: Point; b: Point } | undefined // mouse selection, in rendered rows (stays on the text when it scrolls)
  let dragging = false
  let clicks = 0 // 1, 2 (word) or 3 (line): presses on the same cell less than 400 ms apart
  let lastClick = { t: 0, x: 0, y: 0 }
  let mouseAt = { x: 0, y: 0 } // last drag position, for scrolling while the mouse rests past an edge
  let edgeTimer: NodeJS.Timeout | undefined
  // From the last render, for the mouse: every row (conversation, then the live rows), which rows are wraps,
  // and which row each screen row shows (-1: blank space between the conversation and the input).
  // last: last conversation row on screen; space: screen rows the conversation has
  let rendered = { rows: [] as string[], cont: [] as boolean[], at: [] as number[], last: -1, space: 0 }

  const width = () => (out.columns || 80) - 1 // one spare column: writing the last column breaks clear-to-end-of-line

  function render() {
    const w = width()
    const h = out.rows || 24

    // The command menu sits above the input box. Hints in a column like Claude Code's: names at column 4,
    // hints starting ~42% across (measured from a Claude Code screenshot: column 62 of 139).
    const menu = suggest(input, commands)
    selected = Math.min(selected, Math.max(0, menu.length - 1))
    const column = Math.max(Math.floor(w * 0.42), ...menu.map(c => c.name.length + 4))
    const live = menu.map((c, i) => {
      const name = `  ${i === selected ? '› ' : '  '}${c.name.padEnd(column)}`.slice(0, w)
      const desc = c.desc.slice(0, Math.max(0, w - name.length))
      return i === selected ? orange(name + desc) : name + styleText('dim', desc)
    })
    const rule = orangeDim('─'.repeat(w))
    const right = notice ? green(notice) : corner
    if (right) live.push(' '.repeat(Math.max(0, w - cells(right))) + right)
    const inputTop = live.length + 1
    // State badge first, like Claude Code's mode: 待機 (standby) idle, a blue 審議中 (deliberating) while responding.
    const state = busy ? `${onBlue(' 審議中 ')} ${styleText('bold', eva02(clock(Date.now() - busySince)))} ${styleText('dim', 'responding…')}` : `${orangeDim(' 待機 ')} ${styleText('dim', 'standby · / for commands')}`
    live.push(rule, ...wrap(`${orange('❯')} ${input}`, w), rule, ` ${state}${status ? `${styleText('dim', ' · ')}${status}` : ''}`)

    const body: string[] = []
    const cont: boolean[] = []
    for (const l of [...header, ...lines, ...(pending ? [pending] : [])]) for (const [i, r] of wrap(l, w).entries()) body.push(r), cont.push(i > 0)
    const space = Math.max(0, h - live.length)
    scroll = Math.min(scroll, Math.max(0, body.length - space))
    const end = body.length - scroll
    const first = Math.max(0, end - space)
    const view = body.slice(first, end)
    while (view.length < space) view.push('')
    const at = [...view, ...live].map((_, s) => (s >= space ? body.length + s - space : first + s < end ? first + s : -1))
    rendered = { rows: [...body, ...live], cont: [...cont, ...live.map(() => false)], at, last: end > first ? end - 1 : -1, space }

    // Cursor (1-based) at the end of the input before it, wrapped the same way as the input itself.
    const before = wrap(`❯ ${input.slice(0, cursor)}`, w)
    let row = space + inputTop + before.length
    let col = cells(before.at(-1)!) + 1
    if (col > w) (row++, (col = 1))
    const [a, b] = sel ? ordered(sel.a, sel.b) : []
    const mark = (r: string, s: number) => {
      const i = at[s]
      if (!a || !b || i < a.row || i > b.row) return r
      return highlight(r, i === a.row ? a.col : 0, i === b.row ? b.col + 1 : Infinity)
    }
    const screen = [...view, ...live].slice(0, h).map((r, s) => mark(r, s) + '\x1b[0m\x1b[K').join('\r\n')
    out.write(`\x1b[?25l\x1b[H${screen}\x1b[${row};${col}H\x1b[?25h`)
  }

  function write(text: string) {
    const parts = (pending + text).split('\n')
    pending = parts.pop()!
    lines.push(...parts)
    render()
  }

  const set = (s: string) => {
    input = s
    cursor = s.length
    selected = 0
  }

  async function submit(line: string) {
    if (busy || !line) return
    set('')
    scroll = 0
    busy = true
    busySince = Date.now()
    ticker = setInterval(render, 100) // the timer ticks; redraws stay at 10 a second
    write(echo(line))
    try {
      await onSubmit(line)
    } finally {
      busy = false
      clearInterval(ticker)
      render()
    }
  }

  // Alternate screen + mouse reporting with drags (SGR), like Claude Code. On exit the terminal comes back
  // exactly as it was before Rime started, and the farewell is printed there.
  // Rime draws and copies the selection itself (the terminal's own needs ⌘R in Terminal, ⌥ in iTerm2).
  out.write('\x1b[?1049h\x1b[?1002h\x1b[?1006h')
  process.on('exit', () => out.write(`\x1b[?1002l\x1b[?1006l\x1b[?1049l\x1b[?25h${farewell().replaceAll('\n', '\r\n')}`))

  function notify(text: string) {
    notice = text
    clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => ((notice = ''), render()), 2000) // 2 s, like every short confirmation
    render()
  }

  // The row and cell under the mouse (1-based column x, row y). Blank space above the input counts as the
  // end of the conversation's last row.
  function point(x: number, y: number): Point | undefined {
    const i = rendered.at[y - 1]
    if (i === undefined) return
    if (i >= 0) return { row: i, col: x - 1 }
    return rendered.last >= 0 ? { row: rendered.last, col: Infinity } : undefined
  }

  // While a drag rests on the top row, or below the conversation when it's scrolled up, scroll a row
  // every 50 ms and move the selection's end with it (the terminal sends no events while the mouse rests).
  function edgeScroll() {
    const step = () => (mouseAt.y <= 1 ? 1 : scroll > 0 && mouseAt.y > rendered.space ? -1 : 0)
    if (!step()) return void ((edgeTimer = clearInterval(edgeTimer) as undefined))
    edgeTimer ??= setInterval(() => {
      const before = scroll
      scroll = Math.max(0, scroll + step())
      render() // clamps the scroll at the top
      if (scroll === before || !sel) return void ((edgeTimer = clearInterval(edgeTimer) as undefined))
      const top = mouseAt.y <= 1
      sel.b = { row: top ? rendered.at[0] : rendered.last, col: top ? mouseAt.x - 1 : Infinity }
      render()
    }, 50)
  }

  // Like Claude Code: drag to select, double-click a word, triple-click a line; release copies. A click
  // without a drag clears the selection.
  function mouse(button: number, x: number, y: number, release: boolean) {
    const p = point(x, y)
    if (release) {
      edgeTimer = clearInterval(edgeTimer) as undefined
      if (!dragging || !sel) return
      dragging = false
      const empty = clicks === 1 && sel.a.row === sel.b.row && sel.a.col === sel.b.col
      const text = empty ? '' : selectedText(rendered.rows, rendered.cont, sel.a, sel.b)
      if (!text) return void ((sel = undefined), render())
      copy(text)
      return notify(`copied ${[...text].length} chars to clipboard`)
    }
    if (button === 0) {
      const now = Date.now()
      clicks = now - lastClick.t < 400 && x === lastClick.x && y === lastClick.y ? (clicks % 3) + 1 : 1
      lastClick = { t: now, x, y }
      if (!p) return
      sel = clicks === 2 ? wordAt(rendered.rows, rendered.cont, p) : clicks === 3 ? lineAt(rendered.cont, p.row) : { a: p, b: p }
      dragging = !!sel
    } else if (button === 32 && dragging && sel) {
      mouseAt = { x, y }
      edgeScroll()
      if (!p || edgeTimer) return render()
      sel.b = p
    } else return
    render()
  }
  const close = () => process.exit(0)

  // Mouse reports are taken out of the input before key parsing.
  // ponytail: a mouse report split across two reads leaks as typed text; buffer it if that ever shows up
  const keys = new PassThrough()
  process.stdin.setRawMode(true)
  process.stdin.on('data', (buf: Buffer) => {
    let wheel = 0
    const rest = buf.toString('utf8').replace(MOUSE, (_, b: string, x: string, y: string, kind: string) => {
      const button = +b & ~(4 | 8 | 16) // without Shift/Alt/Ctrl
      if (button === 64) wheel += WHEEL
      else if (button === 65) wheel -= WHEEL
      else mouse(button, +x, +y, kind === 'm')
      return ''
    })
    if (wheel) {
      scroll = Math.max(0, scroll + wheel)
      render()
    }
    if (rest) feed(keys, rest)
  })
  emitKeypressEvents(keys)
  // ponytail: no bracketed paste, so a pasted newline submits; handle it when multi-line input matters
  keys.on('keypress', (str: string | undefined, key: Key = {}) => {
    const menu = suggest(input, commands)
    // Key combinations only when the user asks for one (see DECISIONS.md). Ctrl-C stays: raw mode
    // swallows the terminal's own interrupt, so this is the way out if the input misbehaves.
    if (key.ctrl && key.name === 'c') return close()
    sel = undefined // typing clears the selection, as in Claude Code
    if (key.name === 'return') return void submit(menu.length ? menu[selected].name : input.trim())

    if (menu.length && key.name === 'up') selected = (selected + menu.length - 1) % menu.length
    else if (menu.length && key.name === 'down') selected = (selected + 1) % menu.length
    else if (menu.length && key.name === 'tab') set(menu[selected].name)
    else if (key.name === 'escape') set('')
    else if (key.name === 'backspace' && cursor) {
      input = input.slice(0, cursor - 1) + input.slice(cursor)
      cursor--
    } else if (key.name === 'delete') input = input.slice(0, cursor) + input.slice(cursor + 1)
    else if (key.name === 'left') cursor = Math.max(0, cursor - 1)
    else if (key.name === 'right') cursor = Math.min(input.length, cursor + 1)
    else if (key.name === 'home') cursor = 0
    else if (key.name === 'end') cursor = input.length
    else if (str && !key.ctrl && !key.meta && str >= ' ') {
      input = input.slice(0, cursor) + str + input.slice(cursor)
      cursor += str.length
      selected = 0
    } else return
    render()
  })
  out.on('resize', render)

  // Background status, redrawn at most every 100 ms (backfill can change it many times a second).
  function setStatus(text: string) {
    status = text
    statusTimer ??= setTimeout(() => {
      statusTimer = undefined
      render()
    }, 100)
  }

  render()
  const setCorner = (text: string) => ((corner = text), render())
  const setHeader = (text: string) => ((header = text.replace(/\n$/, '').split('\n')), render()) // like write(): a final \n ends the last line
  return { write, status: setStatus, corner: setCorner, header: setHeader, close }
}
