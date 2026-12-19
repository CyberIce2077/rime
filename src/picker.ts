// The `ryosanki --resume` session picker, like Claude Code's (layout and keys recorded from
// `claude --resume`, 2026-12-11; colours from Ryosanki's main window): type to search, ↑/↓ to pick, Space to preview, Ctrl+R to rename,
// Ctrl+A for all projects, Ctrl+B for the current branch only, Enter to resume, Esc to close.
import { basename } from 'node:path'
import { emitKeypressEvents } from 'node:readline'
import { PassThrough } from 'node:stream'
import { styleText } from 'node:util'
import type { SessionRow } from './store.ts'
import { cells, eva02, feed, numeral, orange, orangeDim, printable, telemetry, wrap } from './ui.ts'

// The index in text under a click col cells after its start (past the end: the end).
export function textIndex(text: string, col: number) {
  let used = 0
  for (const [i, ch] of [...text].entries()) {
    if (used + cells(ch) > col) return [...text].slice(0, i).join('').length
    used += cells(ch)
  }
  return text.length
}

type Key = { name?: string; ctrl?: boolean; meta?: boolean }
export type PickerOptions = {
  project: string
  branch?: string // current git branch; no Ctrl+B outside a repo
  list: (project?: string) => SessionRow[] // undefined = every project
  rename: (id: string, name: string) => void
  preview: (r: SessionRow) => string // the conversation as Ryosanki shows it
}

// The main window's palette (ui.ts): orange for the selected session, EVA-02 red for the box you type in,
// dim orange for rules and the idle box, dim for details and hints.
const accent = orange
const gray = (s: string) => styleText('dim', s)
const bold = (s: string) => `\x1b[1m${s}\x1b[22m`
const italic = (s: string) => `\x1b[3m${s}\x1b[23m`

// "now", "12 seconds ago", "1 day ago"; short: "6s ago", "3m ago".
export function ago(iso: string, now = Date.now(), short = false) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 5) return 'now'
  const [n, unit] = s < 60 ? [s, 'second'] : s < 3600 ? [Math.floor(s / 60), 'minute'] : s < 86400 ? [Math.floor(s / 3600), 'hour'] : [Math.floor(s / 86400), 'day']
  return short ? `${n}${unit[0]} ago` : `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

// "512B", "715.8KB", "2MB"
export const size = (b: number) => (b < 1024 ? `${b}B` : b < 1048576 ? `${+(b / 1024).toFixed(1)}KB` : `${+(b / 1048576).toFixed(1)}MB`)

// Word wrap for the hint line (wrap() in ui.ts splits mid-word).
const words = (text: string, w: number) =>
  text.split(' ').reduce<string[]>((rows, word) => {
    if (rows.length && (rows.at(-1) + ' ' + word).length <= w) rows[rows.length - 1] += ' ' + word
    else rows.push(word)
    return rows
  }, [])

// Cells laid out as a table: each column as wide as its widest cell, sizes (column `right`) right-aligned.
// An empty cell keeps its width with a blank separator, so the columns after it stay in line.
export function columns(rows: string[][], right = -1) {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map(r => r[i].length))) ?? []
  return rows.map(r => {
    let line = ''
    r.forEach((cell, i) => {
      if (!widths[i]) return // empty in every row (no branches, or one project): leave the column out
      line += (line ? (cell ? ' · ' : '   ') : '') + (i === right ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))
    })
    return line.trimEnd()
  })
}

const fit = (s: string, w: number) => (s.length > w ? s.slice(0, Math.max(0, w - 1)) + '…' : s)

// 第参話: the session's episode number in formal numerals.
const episodeName = (r: SessionRow) => `第${numeral(r.episode)}話`

// The card a session opens with (resumed, or previewed here), like an episode's title card: the episode
// number and title between double rules, then EPISODE nn · time ago · messages · branch.
export function titleCard(r: SessionRow, w: number) {
  const line = orangeDim('═'.repeat(Math.min(58, w)))
  const meta = [`EPISODE ${String(r.episode).padStart(2, '0')}`, ago(r.updated), `${r.turns * 2} messages`, r.branch].filter(Boolean).join(' · ')
  return [line, ` ${bold(orange(episodeName(r)))}   ${bold(fit(r.title.split('\n')[0], 48))}`, ` ${gray(meta)}`, line].join('\n')
}

// Sessions matching every word typed, in their title, branch or folder.
export const matches = (rows: SessionRow[], query: string) => {
  const q = query.toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter(r => q.every(word => `${r.title} ${r.branch ?? ''} ${r.project}`.toLowerCase().includes(word)))
}

// Resolves with the chosen session, or undefined on Esc / Ctrl+C (the terminal is restored then).
export function pickSession(o: PickerOptions): Promise<SessionRow | undefined> {
  const out = process.stdout
  let all = false // Ctrl+A: every project
  let branchOnly = false // Ctrl+B
  let rows = o.list(o.project)
  let query = ''
  let focus: 'list' | 'search' = 'list'
  let mode: 'list' | 'rename' | 'preview' = 'list'
  let sel = 0
  let top = 0 // first visible session
  let name = '' // rename input
  let at = 0 // the cursor in the input that has focus (search or rename), an index in its text
  // The input with focus, read and written as one (search, or the new name while renaming).
  const field = { get: () => (mode === 'rename' ? name : query), set: (t: string) => void (mode === 'rename' ? (name = t) : (query = t)) }
  const edit = (t: string, cursor: number) => (field.set(t), (at = cursor))
  let scroll = 0 // preview: rows scrolled up from the bottom

  const shown = () => matches(branchOnly ? rows.filter(r => r.branch === o.branch) : rows, query)
  const box = (text: string, color: (s: string) => string, w: number) => [
    `  ${color(`╭${'─'.repeat(w - 2)}╮`)}`,
    `  ${color('│')} ${text}\x1b[${w + 2}G${color('│')}`, // jump to the right border: text may hold colour codes
    `  ${color(`╰${'─'.repeat(w - 2)}╯`)}`,
  ]

  function render() {
    const w = (out.columns || 80) - 1 // one spare column, as in ui.ts
    const h = out.rows || 24
    const list = shown()
    sel = Math.min(sel, Math.max(0, list.length - 1))
    let cursor: [number, number] | undefined // row, column (1-based) when an input has focus
    const screen = ['', orangeDim('─'.repeat(w))]

    if (mode === 'preview') {
      const r = list[sel]
      const body = `${titleCard(r, w)}\n\n${o.preview(r)}`.split('\n').flatMap(l => wrap(l, w))
      const space = Math.max(1, h - 3)
      scroll = Math.min(scroll, Math.max(0, body.length - space))
      const end = body.length - scroll
      const view = body.slice(Math.max(0, end - space), end)
      while (view.length < space) view.unshift('')
      const meta = [ago(r.updated, Date.now(), true), `${r.turns * 2} messages`, r.branch].filter(Boolean).join(' · ')
      screen.splice(0, 2, ...view, orangeDim('─'.repeat(w)), `  ${gray(fit(meta, w - 2))}`, `  ${gray('Enter to resume · Esc to go back')}`)
    } else {
      const bw = w - 3 // box from column 3 to the spare column
      const overflow = (n: number, cap: number) => (n > cap ? gray(` (${sel + 1} of ${n})`) : '')
      const footer = [
        `Ctrl+A to ${all ? 'only show current repo' : 'show all projects'}`,
        o.branch && `Ctrl+B to ${branchOnly ? 'show all branches' : 'only show current branch'}`,
        'Space to preview',
        'Ctrl+R to rename',
        'Type to search',
        'Enter to resume',
        'Esc to close',
      ]
      const hint = words(footer.filter(Boolean).join(' · '), w - 2).map(l => `  ${gray(italic(l))}`)
      const cap = Math.max(1, Math.floor((h - 10 - hint.length + 1) / 3)) // 3 rows per session
      screen.push(`  ${orange('再開')} ${bold('RESUME SESSION')}${mode === 'list' ? overflow(list.length, cap) : ''}`)
      const searching = mode === 'list' && focus === 'search'
      screen.push(...box(query ? fit(`⌕ ${query}`, bw - 4) : gray('⌕ Search…'), searching ? eva02 : orangeDim, bw))
      if (searching) cursor = [5, 7 + Math.min(cells(query.slice(0, at)), bw - 6)]

      if (mode === 'rename') {
        const r = list[sel]
        screen.push('', `  ${orange('改名')} ${bold('NEW SESSION NAME')}`, ...box(name ? fit(name, bw - 4) : gray(fit(r.title.split('\n')[0], bw - 4)), eva02, bw), '', `  ${gray(italic('Enter to save · Esc to cancel'))}`)
        cursor = [10, 5 + Math.min(cells(name.slice(0, at)), bw - 4)]
      } else {
        // What the list shows, as KEY:VALUE: the project (unless all projects) and the branch filter.
        const filter: [string, string][] = [['PROJECT', all ? 'ALL' : basename(o.project)]]
        if (branchOnly && o.branch) filter.push(['BRANCH', o.branch])
        screen.push(`    ${telemetry(filter)}`, '')
        top = Math.min(Math.max(top, sel - cap + 1), sel)
        // column widths from the whole list, so they don't shift while scrolling
        const metas = columns(list.map(r => [`EPISODE ${String(r.episode).padStart(2, '0')}`, ago(r.updated), r.branch ?? '', size(r.bytes), all ? r.project : '']), 3)
        // Each title after its episode (第参話), the episodes padded to one width so the titles line up.
        const ew = Math.max(0, ...list.map(r => cells(episodeName(r))))
        for (const [i, r] of list.slice(top, top + cap).entries()) {
          const on = top + i === sel
          const ep = episodeName(r) + ' '.repeat(ew - cells(episodeName(r)))
          const title = fit(r.title.split('\n')[0], w - 6 - ew)
          const lit = on && !searching // the selected session, unless you're typing in the search box
          screen.push(
            `  ${lit ? accent('❯') : on ? gray('❯') : ' '} ${lit ? bold(orange(ep)) : orangeDim(ep)}  ${lit ? accent(title) : title}`,
            `    ${gray(fit(metas[top + i], w - 4))}`,
            '',
          )
        }
        if (!list.length) screen.push(`    ${gray(query ? 'No matching sessions' : 'No sessions yet')}`, '')
        const more = list.length - top - cap
        if (more > 0) screen.splice(-1, 1, `    ${gray(`↓ ${more} more`)}`, '')
        screen.push(...hint)
      }
    }

    const text = screen
      .slice(0, h)
      .map(r => `\x1b[2K${r}\x1b[0m`) // erase first: the boxes jump over cells to their right border
      .join('\r\n')
    out.write(`\x1b[?25l\x1b[H${text}\x1b[J${cursor ? `\x1b[${cursor[0]};${cursor[1]}H\x1b[?25h` : ''}`)
  }

  return new Promise(resolve => {
    const keys = new PassThrough()
    // A click in the search (or rename) box puts the cursor there, like Claude Code (2026-12-17, asked).
    const onData = (b: Buffer) => {
      const rest = b.toString('utf8').replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, button: string, x: string, y: string, kind: string) => {
        const [row, from] = mode === 'rename' ? [10, 5] : [5, 7] // the text's row and first column (1-based)
        if (+button === 0 && kind === 'M' && mode !== 'preview' && +y === row) {
          if (mode === 'list') focus = 'search'
          at = textIndex(field.get(), +x - from)
          render()
        }
        return ''
      })
      if (rest) feed(keys, rest)
    }
    const finish = (r?: SessionRow) => {
      process.stdin.off('data', onData)
      out.off('resize', render)
      out.write('\x1b[?1000l\x1b[?1006l') // mouse reports off (the main UI turns on its own)
      if (!r) {
        out.write('\x1b[?1049l\x1b[?25h') // back to the terminal as it was
        process.stdin.setRawMode(false)
        process.stdin.pause()
      }
      resolve(r)
    }

    out.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h') // alternate screen (the main UI stays in it after Enter); clicks
    process.stdin.setRawMode(true)
    process.stdin.on('data', onData)
    emitKeypressEvents(keys)
    out.on('resize', render)

    // Typing, Backspace and ←→ in the input with focus, at its cursor; false for any other key.
    function typing(str: string | undefined, key: Key) {
      const t = field.get()
      if (key.name === 'left') at = Math.max(0, at - 1)
      else if (key.name === 'right') at = Math.min(t.length, at + 1)
      else if (key.name === 'backspace') at && edit(t.slice(0, at - 1) + t.slice(at), at - 1)
      else if (printable(str, key)) edit(t.slice(0, at) + str + t.slice(at), at + str!.length)
      else return false
      return true
    }
    // Key combinations as the user asked for (DECISIONS.md, UI rules): Ctrl+A, Ctrl+B, Ctrl+R here only.
    keys.on('keypress', (str: string | undefined, key: Key = {}) => {
      const list = shown()
      const r = list[sel]
      if (key.ctrl && key.name === 'c') return finish()

      if (mode === 'preview') {
        if (key.name === 'return') return finish(r)
        if (key.name === 'escape') mode = 'list'
        else if (key.name === 'up') scroll++
        else if (key.name === 'down') scroll = Math.max(0, scroll - 1)
        else return
      } else if (mode === 'rename') {
        if (key.name === 'return') {
          if (name.trim()) o.rename(r.id, name.trim())
          rows = o.list(all ? undefined : o.project)
          mode = 'list'
        } else if (key.name === 'escape') mode = 'list'
        else if (!typing(str, key)) return
      } else if (key.name === 'return') {
        if (r) return finish(r)
      } else if (key.name === 'escape') {
        if (!query) return finish()
        query = ''
        at = 0
        focus = 'list'
      } else if (key.ctrl && key.name === 'a') {
        all = !all
        rows = o.list(all ? undefined : o.project)
        sel = top = 0
      } else if (key.ctrl && key.name === 'b' && o.branch) {
        branchOnly = !branchOnly
        sel = top = 0
      } else if (key.ctrl && key.name === 'r') {
        if (!r) return
        mode = 'rename'
        name = ''
        at = 0
      } else if (key.name === 'up') {
        focus = 'list'
        sel = Math.max(0, sel - 1)
      } else if (key.name === 'down') {
        focus = 'list'
        sel = Math.min(list.length - 1, sel + 1)
      } else if (str === ' ' && (focus === 'list' || !query)) {
        if (!r) return
        mode = 'preview'
        scroll = 0
      } else if ((focus === 'search' && (key.name === 'left' || key.name === 'right')) || key.name === 'backspace' || printable(str, key)) {
        if (focus === 'list') at = query.length // typing in the list goes to the end of the search
        focus = 'search'
        const before = query
        typing(str, key)
        if (query !== before) sel = top = 0
      } else return
      render()
    })

    render()
  })
}
