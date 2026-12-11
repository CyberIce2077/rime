// Terminal UI like Claude Code's: output goes into the terminal's own scrollback (native wheel scrolling
// and text selection), and the input box stays anchored to the window's last row. "/" opens a command menu.
import { createInterface, emitKeypressEvents } from 'node:readline'
import { styleText } from 'node:util'

export type Command = { name: string; desc: string; run: () => void | Promise<void> }
type Key = { name?: string; ctrl?: boolean; meta?: boolean }

// Commands matching what's typed, while the input is a single "/word".
export const suggest = (input: string, commands: Command[]) =>
  /^\/\S*$/.test(input) ? commands.filter(c => c.name.startsWith(input)) : []

// Split a line into rows of w visible chars; ANSI style codes don't count toward the width.
// ponytail: splits mid-word and counts 1 cell per char (wide chars/emoji miscount); word wrap when it bothers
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
    if (visible === w) {
      rows.push(row)
      row = style
      visible = 0
    }
    row += line[i++]
    visible++
  }
  rows.push(row)
  return rows
}

// How many blank rows to put above the live region so it still ends on the window's last row.
// The region's top sits `height` rows above the bottom; `committed` + `rows` are written from there.
export const padding = (height: number, committed: number, rows: number) => Math.max(0, height - committed - rows)

export function startUI(commands: Command[], onSubmit: (line: string) => Promise<void>) {
  const out = process.stdout
  const tty = process.stdin.isTTY && out.isTTY
  if (!tty) {
    // Piped input: plain line loop, no live region (used for scripted runs).
    ;(async () => {
      for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await onSubmit(line.trim())
    })()
    return { write: (text: string) => void out.write(text), close: () => process.exit(0) }
  }

  let input = ''
  let cursor = 0
  let selected = 0
  let busy = false
  let pending = '' // streamed output without its newline yet; shown at the top of the live region
  let height = 1 // rows the live region takes; it always ends on the window's last row
  let gap = 0 // blank rows directly above the region, left when it shrank

  const width = () => (out.columns || 80) - 1 // one spare column: writing the last column breaks clear-to-end-of-line

  function live() {
    const w = width()
    const rule = styleText('dim', '─'.repeat(w))
    const rows = pending ? wrap(pending, w) : []
    rows.push(rule)
    const top = rows.length
    rows.push(...wrap('› ' + input, w), rule)

    const menu = suggest(input, commands)
    selected = Math.min(selected, Math.max(0, menu.length - 1))
    const pad = Math.max(0, ...menu.map(c => c.name.length)) + 4
    menu.forEach((c, i) => {
      const name = `${i === selected ? '› ' : '  '}${c.name.padEnd(pad)}`.slice(0, w)
      const desc = c.desc.slice(0, Math.max(0, w - name.length))
      rows.push(i === selected ? styleText('cyan', name + desc) : name + styleText('dim', desc))
    })
    if (!menu.length) rows.push(styleText('dim', busy ? '  responding…' : '  / for commands · ctrl-d to quit'))

    const pos = 2 + cursor // after "› "
    return { rows, row: top + Math.floor(pos / w), col: pos % w }
  }

  const screenRows = () => out.rows || 24
  const cursorTo = (row: number, col: number) => `\x1b[${screenRows() - height + 1 + row};${col + 1}H\x1b[?25h`

  // Print `committed` rows into scrollback above the live region, then redraw the region on the last rows.
  // Positions are absolute: the region's top is always `height` rows above the window's bottom.
  function draw(committed: string[] = []) {
    const { rows, row, col } = live()
    const reuse = committed.length ? gap : 0 // new output fills the blank gap above the region first
    const blank = Array<string>(padding(height + reuse, committed.length, rows.length)).fill('')
    gap = (committed.length ? 0 : gap) + blank.length
    const top = Math.max(1, screenRows() - height - reuse + 1)
    height = rows.length
    out.write(
      `\x1b[?25l\x1b[${top};1H\x1b[J` + [...committed, ...blank, ...rows].map(r => r + '\x1b[0m').join('\r\n') + cursorTo(row, col),
    )
  }

  // After a resize the terminal has reflowed everything, so repaint the whole window:
  // the end of the conversation on top, the live region on the last rows.
  // ponytail: whole history kept in memory and rewrapped on each resize
  function repaint() {
    const { rows, row, col } = live()
    const space = Math.max(0, screenRows() - rows.length)
    const body = space ? history.flatMap(l => wrap(l, width())).slice(-space) : []
    const blank = Array<string>(space - body.length).fill('')
    gap = body.length ? 0 : space
    height = rows.length
    out.write('\x1b[?25l\x1b[H' + [...blank, ...body, ...rows].map(r => r + '\x1b[0m\x1b[K').join('\r\n') + '\x1b[J' + cursorTo(row, col))
  }

  const history: string[] = [] // finished output lines, for repainting after a resize
  function write(text: string) {
    const lines = (pending + text).split('\n')
    pending = lines.pop()!
    history.push(...lines)
    draw(lines.flatMap(l => wrap(l, width())))
  }

  const set = (s: string) => {
    input = s
    cursor = s.length
    selected = 0
  }

  async function submit(line: string) {
    if (busy || !line) return
    set('')
    busy = true
    write(`${styleText('dim', '›')} ${line}\n\n`)
    try {
      await onSubmit(line)
    } finally {
      busy = false
      draw()
    }
  }

  // On exit, leave the frame in scrollback and put the shell prompt below it.
  process.on('exit', () => out.write(`\x1b[${screenRows()};1H\r\n\x1b[?25h`))
  const close = () => process.exit(0)

  emitKeypressEvents(process.stdin)
  process.stdin.setRawMode(true)
  // ponytail: no bracketed paste, so a pasted newline submits; handle it when multi-line input matters
  process.stdin.on('keypress', (str: string | undefined, key: Key = {}) => {
    const menu = suggest(input, commands)
    if (key.ctrl && key.name === 'c') return input ? (set(''), draw()) : close()
    if (key.ctrl && key.name === 'd') return input ? undefined : close()
    if (key.name === 'return') return void submit(menu.length ? menu[selected].name : input.trim())

    if (menu.length && key.name === 'up') selected = (selected + menu.length - 1) % menu.length
    else if (menu.length && key.name === 'down') selected = (selected + 1) % menu.length
    else if (menu.length && key.name === 'tab') set(menu[selected].name)
    else if (key.name === 'escape' || (key.ctrl && key.name === 'u')) set('')
    else if (key.name === 'backspace' && cursor) {
      input = input.slice(0, cursor - 1) + input.slice(cursor)
      cursor--
    } else if (key.name === 'delete') input = input.slice(0, cursor) + input.slice(cursor + 1)
    else if (key.name === 'left') cursor = Math.max(0, cursor - 1)
    else if (key.name === 'right') cursor = Math.min(input.length, cursor + 1)
    else if (key.name === 'home' || (key.ctrl && key.name === 'a')) cursor = 0
    else if (key.name === 'end' || (key.ctrl && key.name === 'e')) cursor = input.length
    else if (str && !key.ctrl && !key.meta && str >= ' ') {
      input = input.slice(0, cursor) + str + input.slice(cursor)
      cursor += str.length
      selected = 0
    } else return
    draw()
  })
  out.on('resize', repaint)

  // Start with a blank window: push the shell's content into scrollback, cursor on the last row.
  out.write('\r\n'.repeat(out.rows || 24))
  draw()
  return { write, close }
}
