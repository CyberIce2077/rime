// Full-screen terminal UI like Claude Code's: the alternate screen (so exiting restores the terminal
// exactly as it was), the conversation on top, the input pinned to the bottom, the mouse wheel scrolling
// the conversation, and "/" opening a command menu above the input.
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
// A filled badge: bold text (black unless given) on a colour, like the panels' state fills.
const fill = (n: number, text = '30') => (s: string) => (colors ? `\x1b[48;5;${n};${text};1m${s}\x1b[22;39;49m` : s)
export const onBlue = fill(74)
export const onRed = fill(160) // EVA-02 red: the logo
export const eye = fill(160, '38;5;78') // green on red: EVA-02's eyes in the logo

// A meter like the panels' progress bar: orange cells for the fraction, dim orange for the rest.
export const bar = (fraction: number, n = 8) => {
  const on = Math.round(Math.min(1, Math.max(0, fraction)) * n)
  return orange('▰'.repeat(on)) + orangeDim('▱'.repeat(n - on))
}

const MOUSE = /\x1b\[<(\d+);\d+;\d+[Mm]/g // SGR mouse report; button 64 = wheel up, 65 = wheel down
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

// How a sent message shows in the conversation.
export const echo = (line: string) => `${styleText('dim', '›')} ${line}\n\n`

// `farewell` is printed in the restored terminal on exit (e.g. how to resume the session).
export function startUI(commands: Command[], onSubmit: (line: string) => Promise<void>, farewell: () => string) {
  const out = process.stdout
  const tty = process.stdin.isTTY && out.isTTY
  if (!tty) {
    // Piped input: plain line loop, no screen (used for scripted runs).
    process.on('exit', () => out.write(farewell()))
    ;(async () => {
      for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await onSubmit(line.trim())
      process.exit(0) // input ended: exit now, not when the embedder child goes idle
    })()
    return { write: (text: string) => void out.write(text), status: (_: string) => {}, corner: (_: string) => {}, close: () => process.exit(0) }
  }

  const lines: string[] = [] // finished output lines; ponytail: whole history in memory, rewrapped on every render
  let pending = '' // streamed output without its newline yet
  let input = ''
  let cursor = 0
  let selected = 0
  let scroll = 0 // rows scrolled up from the bottom
  let busy = false
  let status = '' // what runs in the background (the search model), after the hint
  let statusTimer: NodeJS.Timeout | undefined
  let corner = '' // right-aligned above the input, where Claude Code shows the effort (the context meter)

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
    if (corner) live.push(' '.repeat(Math.max(0, w - cells(corner))) + corner)
    const inputTop = live.length + 1
    // State badge first, like Claude Code's mode: 待機 (standby) idle, a blue 審議中 (deliberating) while responding.
    const state = busy ? `${onBlue(' 審議中 ')} ${styleText('dim', 'responding…')}` : `${orangeDim(' 待機 ')} ${styleText('dim', 'standby · / for commands')}`
    live.push(rule, ...wrap(`${orange('❯')} ${input}`, w), rule, ` ${state}${status ? styleText('dim', ` · ${status}`) : ''}`)

    const body = [...lines, ...(pending ? [pending] : [])].flatMap(l => wrap(l, w))
    const space = Math.max(0, h - live.length)
    scroll = Math.min(scroll, Math.max(0, body.length - space))
    const end = body.length - scroll
    const view = body.slice(Math.max(0, end - space), end)
    while (view.length < space) view.push('')

    // Cursor (1-based) at the end of the input before it, wrapped the same way as the input itself.
    const before = wrap(`❯ ${input.slice(0, cursor)}`, w)
    let row = space + inputTop + before.length
    let col = cells(before.at(-1)!) + 1
    if (col > w) (row++, (col = 1))
    const screen = [...view, ...live].slice(0, h).map(r => r + '\x1b[0m\x1b[K').join('\r\n')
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
    write(echo(line))
    try {
      await onSubmit(line)
    } finally {
      busy = false
      render()
    }
  }

  // Alternate screen + mouse reporting (SGR), like Claude Code. On exit the terminal comes back exactly
  // as it was before Rime started, and the farewell is printed there.
  // Text selection needs the terminal's override while Rime runs (Terminal: ⌘R; iTerm2: hold ⌥).
  out.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h')
  process.on('exit', () => out.write(`\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h${farewell().replaceAll('\n', '\r\n')}`))
  const close = () => process.exit(0)

  // Mouse reports are taken out of the input before key parsing.
  // ponytail: a mouse report split across two reads leaks as typed text; buffer it if that ever shows up
  const keys = new PassThrough()
  process.stdin.setRawMode(true)
  process.stdin.on('data', (buf: Buffer) => {
    let wheel = 0
    const rest = buf.toString('utf8').replace(MOUSE, (_, button: string) => {
      if (button === '64') wheel += WHEEL
      if (button === '65') wheel -= WHEEL
      return ''
    })
    if (wheel) {
      scroll = Math.max(0, scroll + wheel)
      render()
    }
    if (rest) keys.write(rest)
  })
  emitKeypressEvents(keys)
  // ponytail: no bracketed paste, so a pasted newline submits; handle it when multi-line input matters
  keys.on('keypress', (str: string | undefined, key: Key = {}) => {
    const menu = suggest(input, commands)
    // Key combinations only when the user asks for one (see DECISIONS.md). Ctrl-C stays: raw mode
    // swallows the terminal's own interrupt, so this is the way out if the input misbehaves.
    if (key.ctrl && key.name === 'c') return close()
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
  return { write, status: setStatus, corner: setCorner, close }
}
