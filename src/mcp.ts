// Ryosanki's own MCP (user, 2026-12-14: "ryosanki is the owner", Claude is one backend among others): its config, its client,
// its sign-in. Provider-independent; the hand-off to a model backend's helper lives in that backend's file.
//   ~/.ryosanki/mcp.json:            { "mcpServers": { name: config }, "projects": { "<folder>": { "mcpServers": {...} } } }
//   <project>/.ryosanki/mcp.json:    { "mcpServers": {...} }   (wins by name; then the folder's entry in ~/.ryosanki/mcp.json)
// config is Claude Code's shape: { command, args, env } (stdio) or { type: "http" | "sse", url, headers }. On first
// run ~/.ryosanki/mcp.json is imported once from Claude Code's ~/.claude.json; from then on Ryosanki reads only its own.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { HOME, PROJECT_DIR } from './home.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { ElicitRequestSchema, type ElicitResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { Answer, Question } from './context.ts'

export type ServerConfig = { type?: 'stdio' | 'http' | 'sse'; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
type McpFile = { mcpServers?: Record<string, ServerConfig>; projects?: Record<string, { mcpServers?: Record<string, ServerConfig> }> }
export type Status = 'connected' | 'needs-auth' | 'failed' | 'off'
// A server Ryosanki connects to itself. reads: tools that run without approval (readOnlyHint, or the name says so).
export type Conn = { name: string; source: 'USER' | 'PROJECT'; config: ServerConfig; status: Status; error?: string; tools: Tool[]; reads: string[]; client?: Client }

export const USER_FILE = join(HOME, 'mcp.json')
const AUTH_FILE = join(HOME, 'mcp-auth.json')
const CALLBACK_PORT = 33418 // the OAuth redirect: http://127.0.0.1:33418/callback, registered with each server
const TIMEOUT = 15_000

const readJson = <T>(path: string, empty: T): T => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return empty
  }
}
// Private files (tokens, and configs can hold keys): only the user can read them.
// mode only applies to a new file: chmod too, so a file the user made by hand (0644) is tightened before it holds a token.
const writePrivate = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
}

// Once, when ~/.ryosanki/mcp.json doesn't exist yet: Claude Code's servers (global and per folder). Returns how many.
export function importClaude(from = join(homedir(), '.claude.json'), to = USER_FILE) {
  if (existsSync(to) || !existsSync(from)) return 0
  const claude = readJson<McpFile>(from, {})
  const projects = Object.fromEntries(Object.entries(claude.projects ?? {}).filter(([, p]) => Object.keys(p.mcpServers ?? {}).length).map(([dir, p]) => [dir, { mcpServers: p.mcpServers }]))
  writePrivate(to, { mcpServers: claude.mcpServers ?? {}, ...(Object.keys(projects).length && { projects }) })
  return Object.keys(claude.mcpServers ?? {}).length + Object.values(projects).reduce((n, p) => n + Object.keys(p.mcpServers ?? {}).length, 0)
}

// The servers for a folder: the user's, then the folder's entry in the user file, then the project's file (wins).
export function configs(cwd: string, user = USER_FILE, project = join(cwd, PROJECT_DIR, 'mcp.json')) {
  const u = readJson<McpFile>(user, {})
  const out = new Map<string, { source: Conn['source']; config: ServerConfig }>()
  for (const [n, c] of Object.entries(u.mcpServers ?? {})) out.set(n, { source: 'USER', config: c })
  for (const [n, c] of Object.entries(u.projects?.[cwd]?.mcpServers ?? {})) out.set(n, { source: 'PROJECT', config: c })
  for (const [n, c] of Object.entries(readJson<McpFile>(project, {}).mcpServers ?? {})) out.set(n, { source: 'PROJECT', config: c })
  return out
}

// A tool without a readOnly hint is a read when its name says so (get, list, search…) and nothing in it says it
// writes. Anything else, unknown included, goes to the user's approval.
// ponytail: name words, not semantics; browser clicks and screenshots always ask. Add an allowlist per tool if it nags.
const READ_WORDS = new Set('get list search read query find fetch retrieve describe lookup whoami context text status summary report log logs transcript transcripts health preview availability snapshot scopes'.split(' '))
const WRITE_WORDS = new Set('send create delete update save reply forward trash untrash mark unmark label unlabel apply move rename upload copy set respond publish edit add merge submit resolve share unshare draft post remove run stop press draw fill clear new open import export download javascript navigate click type form input prepare restore retire request batch'.split(' '))
export function looksRead(tool: string) {
  const words = tool.toLowerCase().split(/[^a-z0-9]+/)
  return words.some(w => READ_WORDS.has(w)) && !words.some(w => WRITE_WORDS.has(w))
}

// OAuth for remote servers (Linear, Sentry…): Ryosanki registers itself, the user signs in once in the browser, tokens
// are kept in ~/.ryosanki/mcp-auth.json (refreshed by the SDK). Connecting never opens a browser: only signIn() does.
type Saved = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens; verifier?: string }
class Auth implements OAuthClientProvider {
  opened?: URL // where to send the user, when a sign-in is needed
  server: string
  constructor(server: string) {
    this.server = server
  }
  get redirectUrl() {
    return `http://127.0.0.1:${CALLBACK_PORT}/callback`
  }
  get clientMetadata() {
    return { client_name: 'Ryosanki', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }
  }
  private get saved(): Saved {
    return readJson<Record<string, Saved>>(AUTH_FILE, {})[this.server] ?? {}
  }
  private save(part: Saved) {
    const all = readJson<Record<string, Saved>>(AUTH_FILE, {})
    writePrivate(AUTH_FILE, { ...all, [this.server]: { ...all[this.server], ...part } })
  }
  clientInformation = () => this.saved.client
  saveClientInformation = (client: OAuthClientInformationMixed) => this.save({ client })
  tokens = () => this.saved.tokens
  saveTokens = (tokens: OAuthTokens) => this.save({ tokens })
  redirectToAuthorization = (url: URL) => void (this.opened = url)
  saveCodeVerifier = (verifier: string) => this.save({ verifier })
  codeVerifier = () => this.saved.verifier ?? ''
  // A revoked or expired sign-in (invalid_grant): forget it, so the server shows NEEDS AUTH and can be signed in again
  // (without this it stayed FAILED: the retry sent the same dead refresh token; found by the mock test, 2026-12-14).
  invalidateCredentials = (scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') => {
    const all = readJson<Record<string, Saved>>(AUTH_FILE, {})
    const s: Saved = { ...all[this.server] }
    if (scope === 'all' || scope === 'tokens') delete s.tokens
    if (scope === 'all' || scope === 'client') delete s.client
    if (scope === 'all' || scope === 'verifier') delete s.verifier
    writePrivate(AUTH_FILE, { ...all, [this.server]: s })
  }
}

// Playwright MCP defaults Ryosanki sets when the config doesn't (2026-12-14): --output-dir ~/.ryosanki/playwright (it wrote page
// snapshots to .playwright-mcp/ in the user's project); --snapshot-mode none (every navigation and click attached a
// full page snapshot: Teams was two of 67k and 73k characters in one turn, 77k helper tokens; the helper takes one
// when it needs it, see skills/browser-reading).
const withDefaults = (args: string[]) => {
  if (!args.some(a => a.includes('@playwright/mcp'))) return args
  const add = [...(args.includes('--output-dir') ? [] : ['--output-dir', join(HOME, 'playwright')]), ...(args.includes('--snapshot-mode') ? [] : ['--snapshot-mode', 'none'])]
  return [...args, ...add]
}
const transport = (c: ServerConfig, auth: Auth) =>
  c.url
    ? c.type === 'sse'
      ? new SSEClientTransport(new URL(c.url), { authProvider: auth, requestInit: { headers: c.headers } })
      : new StreamableHTTPClientTransport(new URL(c.url), { authProvider: auth, requestInit: { headers: c.headers } })
    : new StdioClientTransport({ command: c.command ?? '', args: withDefaults(c.args ?? []), env: { ...(process.env as Record<string, string>), ...c.env }, stderr: 'ignore' })

const within = <T>(p: Promise<T>, ms = TIMEOUT) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms).unref())])

// A server asking the user mid-task (MCP elicitation, 2026-12-14, picked: in the 質問 box). Ryosanki announces form
// elicitation; each field becomes a question (a choice: its options; yes/no: two; text or a number: your own answer),
// the box titled with the server's name. setAsker: how Ryosanki shows them (the UI's 質問 box); until then: declined.
type Field = { type?: string; title?: string; description?: string; enum?: string[]; enumNames?: string[]; oneOf?: { const: string; title?: string }[]; items?: { enum?: string[]; anyOf?: { const: string; title?: string }[] }; default?: unknown }
type Form = { message: string; requestedSchema: { properties: Record<string, Field>; required?: string[] } }
let asker: ((qs: Question[]) => Promise<(Answer | undefined)[]>) | undefined
export const setAsker = (choose: typeof asker) => void (asker = choose)
const choicesOf = (f: Field) =>
  f.oneOf?.map(o => ({ value: o.const, label: o.title ?? o.const })) ??
  f.items?.anyOf?.map(o => ({ value: o.const, label: o.title ?? o.const })) ??
  (f.enum ?? f.items?.enum)?.map((v, i) => ({ value: v, label: f.enumNames?.[i] ?? v })) ??
  (f.type === 'boolean' ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }] : [])
export function formQuestions(server: string, form: Form): Question[] {
  return Object.entries(form.requestedSchema.properties).map(([key, f], i) => ({
    from: server,
    header: (f.title ?? key).slice(0, 12),
    question: [i === 0 ? form.message : '', f.description ?? (i === 0 ? '' : f.title ?? key)].filter(Boolean).join('\n') || key,
    multiSelect: f.type === 'array',
    // The 質問 box shows up to 4; more choices can be typed as your own answer. A default is offered first.
    options: (choicesOf(f).length ? choicesOf(f).map(c => ({ label: c.label })) : f.default !== undefined ? [{ label: String(f.default), description: 'default' }] : []).slice(0, 4),
  }))
}
// The answers as the server's content: values typed back (numbers, true/false, the choice's value; typed text matches
// a choice in any case), a skipped required field or an answer the field can't take declines the form (a server
// errored on `marketing` for a choice and `3.5` for an integer, found by the UI test), 協議 LET'S TALK FIRST cancels it.
export function formResult(form: Form, answers: (Answer | undefined)[]): ElicitResult {
  if (answers.some(a => a?.talk || a?.cancel)) return { action: 'cancel' }
  const content: Record<string, string | number | boolean | string[]> = {}
  for (const [i, [key, f]] of Object.entries(form.requestedSchema.properties).entries()) {
    const a = answers[i]
    const raw = a?.text ?? a?.picked[0]
    if (!a || raw === undefined) {
      if (form.requestedSchema.required?.includes(key)) return { action: 'decline' }
      continue
    }
    // A choice by its label or value, any case; typed text that is none of the choices declines (the server rejects it).
    const choices = choicesOf(f)
    const value = (s: string) => (choices.length ? choices.find(c => [c.label, String(c.value)].some(x => x.toLowerCase() === s.trim().toLowerCase()))?.value : s)
    if (f.type === 'array') {
      const vs = [...a.picked, ...(a.text ? [a.text] : [])].map(value)
      if (vs.some(v => v === undefined)) return { action: 'decline' }
      content[key] = vs.map(String)
    }
    else if (f.type === 'number' || f.type === 'integer') {
      const n = Number(raw)
      if (Number.isNaN(n) || (f.type === 'integer' && !Number.isInteger(n))) return { action: 'decline' }
      content[key] = n
    } else if (f.type === 'boolean') {
      const v = value(raw) ?? (/^(y|yes|true)$/i.test(raw) ? true : /^(n|no|false)$/i.test(raw) ? false : undefined)
      if (typeof v !== 'boolean') return { action: 'decline' } // "maybe" isn't a no
      content[key] = v
    }
    else {
      const v = value(raw)
      if (v === undefined) return { action: 'decline' }
      content[key] = String(v)
    }
  }
  return { action: 'accept', content }
}

// Connects and lists the tools; never throws (a failure is a status).
export async function connect(name: string, source: Conn['source'], config: ServerConfig): Promise<Conn> {
  const auth = new Auth(name)
  const client = new Client({ name: 'ryosanki', version: '1' }, { capabilities: { elicitation: { form: {} } } })
  client.setRequestHandler(ElicitRequestSchema, async req => {
    const p = req.params as Partial<Form> & { mode?: string }
    if (p.mode === 'url' || !p.requestedSchema || !asker) return { action: 'decline' } // a sign-in link: not supported yet
    const form = p as Form
    return formResult(form, await asker(formQuestions(name, form)))
  })
  const conn: Conn = { name, source, config, status: 'failed', tools: [], reads: [] }
  try {
    await within(client.connect(transport(config, auth)))
    conn.tools = (await within(client.listTools())).tools
    conn.reads = conn.tools.filter(t => t.annotations?.readOnlyHint || looksRead(t.name)).map(t => t.name)
    return { ...conn, status: 'connected', client }
  } catch (e) {
    void client.close().catch(() => {})
    return e instanceof UnauthorizedError || auth.opened ? { ...conn, status: 'needs-auth' } : { ...conn, error: (e as Error).message.split('\n')[0] }
  }
}

// Every server of the folder, connected at once (off: the names turned off in /mcp, not connected).
export const connectAll = (cwd: string, off: string[] = []): Promise<Conn[]> =>
  Promise.all([...configs(cwd)].map(([name, { source, config }]) => (off.includes(name) ? { name, source, config, status: 'off' as const, tools: [], reads: [] } : connect(name, source, config))))

// Sign in to a remote server: open the browser on its sign-in page, wait for the redirect back to Ryosanki (3 minutes at
// most), keep the tokens, then connect.
const browser = (url: string) => void spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
// open: how the sign-in page is shown (the browser; a test passes its own).
// signal: Esc in /mcp cancels the wait for the browser (2026-12-16: Ryosanki sat on it for 3 minutes with no way out).
export async function signIn(name: string, source: Conn['source'], config: ServerConfig, open = browser, signal?: AbortSignal): Promise<Conn> {
  if (!config.url) return connect(name, source, config)
  const auth = new Auth(name)
  const t = transport(config, auth) as StreamableHTTPClientTransport
  const probe = new Client({ name: 'ryosanki', version: '1' })
  try {
    await within(probe.connect(t)) // already signed in: nothing to do
    void probe.close().catch(() => {})
  } catch (e) {
    if (!auth.opened) return { name, source, config, status: 'failed', error: (e as Error).message, tools: [], reads: [] }
    try {
      await t.finishAuth(await callback(name, auth.opened, auth.redirectUrl, open, signal))
    } catch (e) {
      return { name, source, config, status: 'needs-auth', error: (e as Error).message, tools: [], reads: [] }
    }
  }
  return connect(name, source, config)
}

// The page the browser shows after the redirect (asked 2026-12-14: a bare line of text looked like nothing happened;
// then "some evangelion design from the design md"): the MAGI look of docs/DESIGN.md on the terminal's black: hazard
// stripes, the EVA-02 red 量産機 chip with green eyes, kanji between thin green rules, a filled state badge (green 承認 /
// red 否決, black bold text), KEY:VALUE telemetry, a letter-spaced footer.
const esc = (s: string) => s.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`)
export function signedPage(server: string, ok: boolean, error = '') {
  const [kanji, word, fill] = ok ? ['承認', 'APPROVED', '#5BE08A'] : ['否決', 'DENIED', '#E8302A']
  const rows: [string, string][] = [['SERVER', server.toUpperCase()], ['AUTH', ok ? 'OAUTH' : 'NOT SAVED'], ['STATUS', ok ? 'CONNECTED' : esc(error.toUpperCase() || 'NO CODE')]]
  return `<!doctype html><meta charset="utf-8"><title>Ryosanki · ${ok ? 'signed in' : 'sign-in failed'}: ${esc(server)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #000; color: #ddd; font: 15px/1.5 ui-monospace, Menlo, monospace }
  body::after { content: ''; position: fixed; inset: 0; pointer-events: none; background: repeating-linear-gradient(#0000 0 2px, #0003 2px 3px) } /* scanlines */
  .panel { width: min(640px, 92vw); border: 1px solid #583916; clip-path: polygon(18px 0, 100% 0, 100% calc(100% - 18px), calc(100% - 18px) 100%, 0 100%, 0 18px) }
  .hazard { height: 14px; background: repeating-linear-gradient(-45deg, #FF9A1F 0 10px, #000 10px 20px); opacity: .85 }
  .in { padding: 22px 28px }
  .head { display: flex; align-items: center; gap: 16px }
  .chip { background: #D70000; color: #000; font-weight: 700; padding: 4px 8px; letter-spacing: .1em }
  .chip i { color: #5BE08A; font-style: normal }
  .name { color: #FF9A1F; font-weight: 700; letter-spacing: .25em }
  .rule { display: flex; align-items: center; gap: 12px; margin: 22px 0 14px; color: #FF9A1F; font-weight: 700 }
  .rule::before, .rule::after { content: ''; flex: 1; height: 1px; background: #548D67 }
  .badge { display: inline-block; background: ${fill}; color: #000; font-weight: 700; font-size: 26px; padding: 6px 16px; letter-spacing: .08em }
  .tele { margin: 18px 0 6px }
  .tele b { color: #FF9A1F; font-weight: 400 } .tele span { margin-right: 22px; white-space: nowrap; display: inline-block }
  .msg { color: #bbb } .foot { margin-top: 22px; color: #583916; letter-spacing: .35em; font-size: 12px }
</style>
<div class="panel"><div class="hazard"></div><div class="in">
  <div class="head"><span class="chip"><i>▪</i>量産機<i>▪</i></span><span class="name">RYOSANKI</span></div>
  <div class="rule">決議 RESOLUTION</div>
  <div class="badge">${kanji} ${word}</div>
  <div class="tele">${rows.map(([k, v]) => `<span><b>${k}:</b>${v}</span>`).join('')}</div>
  <div class="msg">${ok ? 'You can close this tab: Ryosanki is back in front, the server already connected.' : 'Go back to Ryosanki and press Enter on the server to try again.'}</div>
  <div class="foot">RYOSANKI // MCP AUTHENTICATION</div>
</div><div class="hazard"></div></div>
${ok ? '<script>setTimeout(() => window.close(), 4000)</script>' : ''}`
}
// After the redirect, bring the terminal Ryosanki runs in back to the front (macOS; `open -a` needs no permission), so the
// user lands where the server just turned CONNECTED. ponytail: known terminals only; add more names when asked.
const TERMINALS: Record<string, string> = { Apple_Terminal: 'Terminal', 'iTerm.app': 'iTerm', vscode: 'Visual Studio Code', WezTerm: 'WezTerm', ghostty: 'Ghostty', WarpTerminal: 'Warp' }
const back = () => {
  const app = TERMINALS[process.env.TERM_PROGRAM ?? '']
  if (process.platform === 'darwin' && app) spawn('open', ['-a', app], { stdio: 'ignore', detached: true }).unref()
}

// Listens for the redirect, then opens the browser on the sign-in page; resolves with the code.
const callback = (name: string, page: URL, redirect: string, open: (url: string) => void, signal?: AbortSignal) =>
  new Promise<string>((ok, no) => {
    const server = createServer((req, res) => {
      res.setHeader('Connection', 'close') // or server.close() waits ~3 s for the browser's keep-alive
      const url = new URL(req.url ?? '/', redirect)
      if (url.pathname !== '/callback') return void ((res.statusCode = 404), res.end()) // e.g. /favicon.ico
      const got = url.searchParams
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(signedPage(name, !!got.get('code'), got.get('error') ?? ''))
      done()
      back()
      got.get('code') ? ok(got.get('code')!) : no(new Error(got.get('error') ?? 'no code'))
    })
    const timer = setTimeout(() => (done(), no(new Error('sign-in timed out'))), 180_000)
    const cancel = () => (done(), no(new Error('sign-in cancelled')))
    const done = () => (clearTimeout(timer), signal?.removeEventListener('abort', cancel), server.close())
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    server.on('error', e => (done(), no(e)))
    server.listen(CALLBACK_PORT, '127.0.0.1', () => open(page.href))
  })

// The Playwright extension's token (2026-12-14: without it, Chrome shows the extension's connect page for every new Ryosanki
// session). needsToken: a Playwright server in extension mode with no token yet; /mcp → Enter saves it from the clipboard.
export const TOKEN_ENV = 'PLAYWRIGHT_MCP_EXTENSION_TOKEN'
export const needsToken = (c: ServerConfig) => !!c.args?.includes('--extension') && !!c.args.some(a => a.includes('@playwright/mcp')) && !c.env?.[TOKEN_ENV]
// The token out of whatever the extension's Manage clients page copied: the bare token, NAME=token, or a JSON / JS
// snippet with the name in it (a 351-character snippet was pasted once).
export function parseToken(text: string) {
  const t = text.trim()
  const at = t.indexOf(TOKEN_ENV)
  if (at >= 0) return t.slice(at + TOKEN_ENV.length).match(/[A-Za-z0-9_-]{20,}/)?.[0]
  return /^[A-Za-z0-9_-]{20,}$/.test(t) ? t : undefined
}

// Sets an env value on a server in the file its config came from (same precedence as configs()).
export function setEnv(name: string, cwd: string, key: string, value: string, user = USER_FILE, project = join(cwd, PROJECT_DIR, 'mcp.json')) {
  for (const [file, pick] of [
    [project, (j: McpFile) => j.mcpServers?.[name]],
    [user, (j: McpFile) => j.projects?.[cwd]?.mcpServers?.[name]],
    [user, (j: McpFile) => j.mcpServers?.[name]],
  ] as const) {
    const j = readJson<McpFile>(file, {})
    const c = pick(j)
    if (!c) continue
    c.env = { ...c.env, [key]: value }
    writePrivate(file, j)
    return c
  }
}

// What the clipboard holds (macOS pbpaste; elsewhere xclip), '' when it can't be read.
export const clipboard = () => {
  try {
    return execFileSync(process.platform === 'darwin' ? 'pbpaste' : 'xclip', process.platform === 'darwin' ? [] : ['-o', '-selection', 'clipboard'], { encoding: 'utf8', timeout: 2000 })
  } catch {
    return ''
  }
}

// Adding a server from /mcp (2026-12-14): whatever a server's instructions give you, pasted as is. A command
// (`npx -y @playwright/mcp@latest`: stdio), a URL (http; sse when it ends in /sse), Claude Code's
// `claude mcp add [--transport http|sse] [-e K=V] [-H "K: V"] <name> [--] <command or url> [args]`, or JSON
// (`{"mcpServers": {"name": {...}}}`, `{"name": {...}}` or one server's `{...}`). Returns the config and a name to
// suggest; undefined when it's none of these.
export function parseServerLine(text: string): { name: string; config: ServerConfig } | undefined {
  const t = text.trim()
  if (!t) return
  if (t.startsWith('{')) {
    let j: Record<string, unknown>
    try {
      j = JSON.parse(t)
    } catch {
      return
    }
    const isConfig = (x: unknown): x is ServerConfig => !!x && typeof x === 'object' && ('command' in x || 'url' in x)
    if (isConfig(j)) return { name: nameOf(j), config: j }
    const servers = (j.mcpServers ?? j) as Record<string, unknown>
    const [name, config] = Object.entries(servers).find(([, c]) => isConfig(c)) ?? []
    return name && isConfig(config) ? { name, config } : undefined
  }
  const words = shellWords(t)
  if (words[0] === 'claude' && words[1] === 'mcp' && words[2] === 'add') {
    const rest = words.slice(3)
    let transport = ''
    const env: Record<string, string> = {}
    const headers: Record<string, string> = {}
    const plain: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]
      if (w === '--') (plain.push(...rest.slice(i + 1)), (i = rest.length))
      else if (w === '--transport' || w === '-t') transport = rest[++i] ?? ''
      else if (w === '--env' || w === '-e') ((kv: string) => (env[kv.split('=')[0]] = kv.slice(kv.indexOf('=') + 1)))(rest[++i] ?? '')
      else if (w === '--header' || w === '-H') ((kv: string) => (headers[kv.split(':')[0].trim()] = kv.slice(kv.indexOf(':') + 1).trim()))(rest[++i] ?? '')
      else if (w === '--scope' || w === '-s') i++
      else plain.push(w)
    }
    const [name, target, ...args] = plain
    if (!name || !target) return
    const config: ServerConfig = /^https?:\/\//.test(target) ? { type: transport === 'sse' ? 'sse' : 'http', url: target } : { command: target, args }
    if (Object.keys(env).length) config.env = env
    if (Object.keys(headers).length) config.headers = headers
    return { name, config }
  }
  if (/^https?:\/\/\S+$/.test(t)) {
    const config: ServerConfig = { type: /\/sse\/?$/.test(t) ? 'sse' : 'http', url: t }
    return { name: nameOf(config), config }
  }
  const [command, ...args] = words
  const config: ServerConfig = { command, args }
  return { name: nameOf(config), config }
}

// A name to suggest: the host's main word for a URL (mcp.linear.app → linear), the package for a command run by a
// launcher (npx -y @playwright/mcp@latest → playwright), otherwise the command's own name.
function nameOf(c: ServerConfig) {
  if (c.url) {
    const parts = new URL(c.url).hostname.split('.').filter(p => !/^(mcp|api|www)$/.test(p))
    return clean(parts.length > 1 ? parts[parts.length - 2] : parts[0] ?? 'server')
  }
  const cmd = (c.command ?? '').split('/').pop() ?? ''
  const launcher = /^(npx|bunx|pnpx|uvx|pipx|deno)$/.test(cmd)
  const pkg = launcher ? c.args?.find(a => !a.startsWith('-') && a !== 'run' && a !== 'dlx') : undefined
  // An interpreter running a script (node server.js, python3 -m x, bun run y.ts): the script's or module's name.
  const script = /^(node|python3?|bun|ruby|tsx|ts-node)$/.test(cmd) ? c.args?.find(a => !a.startsWith('-') && a !== 'run') : undefined
  return clean(pkg ?? (script ? script.split('/').pop()!.replace(/\.[a-z]+$/, '') : cmd || 'server'))
}
const clean = (s: string) =>
  s.replace(/(?<=.)@[^@/]*$/, '').replace(/^@([^/]+)\/(mcp|server|mcp-server)$/i, '$1').replace(/^@[^/]+\//, '').replace(/^(mcp-server-|server-|mcp-)|(-mcp-server|-mcp|-server)$/gi, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'server'

// Splits a shell line into words: spaces separate, quotes group, no expansion.
function shellWords(line: string) {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3])
}

// Saves a server in ~/.ryosanki/mcp.json: for all projects, or this folder's entry. Refuses a name already there.
export function addServer(name: string, config: ServerConfig, scope: 'all' | 'project', cwd: string, user = USER_FILE) {
  const j = readJson<McpFile>(user, {})
  const at = scope === 'all' ? (j.mcpServers ??= {}) : (((j.projects ??= {})[cwd] ??= {}).mcpServers ??= {})
  if (at[name]) throw new Error(`a server named ${name} is already there`)
  at[name] = config
  writePrivate(user, j)
}
