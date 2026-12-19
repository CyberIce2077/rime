// Reading and driving macOS apps (their accessibility tree, clicks, keys, window screenshots), Ryosanki's own: mac.swift
// is built on first use with swiftc into ~/.ryosanki/bin/ryosanki-mac, and again whenever its SHA-256 (kept next to the
// binary) changes. Every command prints JSON; one that fails prints {"error"} and exits 1, which throws here.
// Nothing here asks macOS for a permission: check() reads whether Accessibility and Screen Recording are granted.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOME } from './home.ts'

export const SOURCE = fileURLToPath(new URL('./mac.swift', import.meta.url))
export const BIN = join(HOME, 'bin', 'ryosanki-mac')

export type Element = { id: string; role: string; title?: string; desc?: string; value?: string; ident?: string; enabled?: false; frame?: [number, number, number, number] }
export type Window = { id: number; title: string; frame: [number, number, number, number] | [] }
export type App = { pid: number; name: string; bundle: string; status?: true; windows: Window[] }

type Result = { code: number; stdout: string; stderr: string }
const exec = (file: string, args: string[], timeout: number) =>
  new Promise<Result>((resolve, reject) =>
    execFile(file, args, { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err?.killed) return reject(new Error(`${file} ${args[0] ?? ''} timed out after ${timeout / 1000} s`))
      if (err && typeof err.code !== 'number') return reject(err) // not started (ENOENT, …)
      resolve({ code: (err?.code as number | undefined) ?? 0, stdout, stderr })
    }))

// The hash to build for, or undefined when the binary matches the source.
export function stale(source = SOURCE, bin = BIN) {
  const hash = createHash('sha256').update(readFileSync(source)).digest('hex')
  const built = existsSync(bin) && existsSync(`${bin}.sha256`) && readFileSync(`${bin}.sha256`, 'utf8').trim()
  return built === hash ? undefined : hash
}

export async function build(source = SOURCE, bin = BIN) {
  if (process.platform !== 'darwin') throw new Error('controlling apps needs macOS')
  const hash = stale(source, bin)
  if (!hash) return bin
  // Checked first: without the tools, /usr/bin/swiftc pops up an install dialog instead of failing.
  const tools = await exec('xcode-select', ['-p'], 10_000).catch(() => ({ code: 1 }))
  if (tools.code) throw new Error('building the Mac helper needs swiftc: install the Xcode command line tools (xcode-select --install)')
  mkdirSync(dirname(bin), { recursive: true })
  const part = `${bin}.${process.pid}.part` // two Ryosanki instances building at once don't collide
  try {
    const r = await exec('swiftc', ['-O', '-o', part, source], 300_000)
    if (r.code) throw new Error(`building the Mac helper failed:\n${(r.stderr || r.stdout).trim().slice(-2000)}`)
    renameSync(part, bin)
    writeFileSync(`${bin}.sha256`, hash)
  } finally {
    rmSync(part, { force: true })
  }
  return bin
}

let built: Promise<string> | undefined
const binary = () => (built ??= build().catch(e => ((built = undefined), Promise.reject(e))))

export function parse(r: Result) {
  let o: any
  try {
    o = JSON.parse(r.stdout)
  } catch {
    throw new Error(`the Mac helper failed (exit ${r.code}): ${(r.stdout + r.stderr).trim().slice(-1000)}`) // a crash
  }
  if (o.error) throw new Error(o.error)
  return o
}

const opt = (name: string, v?: string | number) => (v === undefined ? [] : [`--${name}`, String(v)])
export const argv = {
  check: () => ['check'],
  apps: () => ['apps'],
  tree: (app: string, depth?: number) => ['tree', app, ...opt('depth', depth)],
  wait: (app: string, el: string, timeout?: number) => ['wait', app, el, ...opt('timeout', timeout)],
  press: (app: string, el: string, timeout?: number) => ['press', app, el, ...opt('timeout', timeout)],
  rightClick: (app: string, el: string, timeout?: number) => ['right-click', app, el, ...opt('timeout', timeout)],
  menu: (app: string, el: string, item: string, timeout?: number) => ['menu', app, el, item, ...opt('timeout', timeout)],
  type: (app: string, text: string) => ['type', app, text],
  key: (app: string, combo: string) => ['key', app, combo],
  menubar: (app: string, path: string) => ['menubar', app, path],
  clickStatus: (app: string) => ['click-status', app],
  screenshot: (app: string, out: string, window?: string) => ['screenshot', app, ...opt('window', window), '--out', out],
}

// Commands that wait for an element get its time on top of their own.
export const mac = async (args: string[], waitS = 0) => parse(await exec(await binary(), args, 30_000 + waitS * 1000))

export const check = (): Promise<{ accessibility: boolean; screenRecording: boolean }> => mac(argv.check())
export const apps = (): Promise<{ apps: App[] }> => mac(argv.apps())
export const tree = (app: string, depth?: number): Promise<{ app: string; pid: number; elements: Element[] }> => mac(argv.tree(app, depth))
export const wait = (app: string, el: string, timeout = 5): Promise<{ element: Element; ms: number }> => mac(argv.wait(app, el, timeout), timeout)
export const press = (app: string, el: string, timeout = 5): Promise<{ pressed?: string; clicked?: string; waited: number }> => mac(argv.press(app, el, timeout), timeout)
export const rightClick = (app: string, el: string, timeout = 5): Promise<{ clicked: string; waited: number; items: Element[] }> => mac(argv.rightClick(app, el, timeout), timeout)
export const menu = (app: string, el: string, item: string, timeout = 5): Promise<{ picked: string; waited: number }> => mac(argv.menu(app, el, item, timeout), timeout)
export const typeText = (app: string, text: string): Promise<{ typed: number }> => mac(argv.type(app, text))
export const key = (app: string, combo: string): Promise<{ key: string }> => mac(argv.key(app, combo))
export const menubar = (app: string, path: string): Promise<{ picked: string }> => mac(argv.menubar(app, path))
export const clickStatus = (app: string): Promise<{ clicked: string }> => mac(argv.clickStatus(app))
// The PNG's path (long side at most 1568 px).
export const screenshot = async (app: string, out = join(tmpdir(), `ryosanki-mac-${Date.now()}.png`), window?: string): Promise<string> =>
  (await mac(argv.screenshot(app, out, window))).path

// The main model's computer tool (2026-12-17, the user picked S-A R-A A-A from docs/computer-drafts.ts): one action a
// call. apps, list, wait and screenshot only look; the rest act. callLine is what the step row says (R-A).
export const ACTIONS = ['apps', 'list', 'wait', 'screenshot', 'press', 'right_click', 'menu', 'type', 'key', 'menubar', 'click_status'] as const
export type Action = (typeof ACTIONS)[number]
export const LOOKS: readonly Action[] = ['apps', 'list', 'wait', 'screenshot']
export type Call = { action: Action; app?: string; element?: string; item?: string; text?: string; timeout?: number }
export const callLine = (c: Call) =>
  [c.action.replace('_', '-').toUpperCase(), [c.app, c.action === 'wait' && c.element ? `"${c.element}"` : c.element, c.item].filter(Boolean).join(' › '), c.text && (c.action === 'type' ? `"${c.text}"` : c.text)].filter(Boolean).join('  ').replace(/^(\S+)  /, '$1 ')
const show = (e: Element) => [e.id, e.role, e.title && `"${e.title}"`, e.desc && `desc="${e.desc}"`, e.value !== undefined && `value="${e.value}"`, e.ident && `ident=${e.ident}`, e.enabled === false && 'disabled'].filter(Boolean).join(' ')
// The result as the model reads it, or the screenshot's file (read as an image by the caller).
export async function computer(c: Call): Promise<string | { image: string }> {
  const need = (v: string | undefined, what: string) => v ?? (() => { throw new Error(`${c.action} needs ${what}`) })()
  const app = c.action === 'apps' ? '' : need(c.app, 'an app')
  const t = c.timeout ?? 5
  switch (c.action) {
    case 'apps': return (await apps()).apps.map(a => `${a.name} (${a.bundle}, pid ${a.pid})${a.status ? ' menu bar icon' : ''}${a.windows.length ? ` windows: ${a.windows.map(w => `"${w.title}"`).join(', ')}` : ''}`).join('\n')
    case 'list': { const r = await tree(app); return `${r.elements.length} elements in ${r.app} (ids hold until the window changes; titles are steadier)\n${r.elements.map(show).join('\n')}` }
    case 'wait': { const r = await wait(app, need(c.element, 'an element'), t); return `there after ${r.ms} ms: ${show(r.element)}` }
    case 'screenshot': return { image: await screenshot(app) }
    // Said by the name the model gave, not the helper's id: ids shift when the window changes, and a later list
    // made the pressed ids look like other buttons (2026-12-17, Calculator: "7 × 6" read as 9, 5, Point).
    case 'press': { const r = await press(app, need(c.element, 'an element'), t); return `${r.pressed ? 'pressed' : 'clicked'} "${c.element}"` }
    case 'right_click': { const r = await rightClick(app, need(c.element, 'an element'), t); return `right-clicked "${c.element}"; the menu: ${r.items.map(i => i.title ?? i.desc ?? i.id).join(', ') || 'nothing opened'}` }
    case 'menu': return `picked ${(await menu(app, need(c.element, 'an element'), need(c.item, 'an item'), t)).picked}`
    case 'type': return `typed ${(await typeText(app, need(c.text, 'text'))).typed} characters`
    case 'key': return `sent ${(await key(app, need(c.text, 'a key in text'))).key}`
    case 'menubar': return `picked ${(await menubar(app, need(c.item, 'a menu path in item'))).picked}`
    case 'click_status': return `clicked ${(await clickStatus(app)).clicked}`
  }
}
