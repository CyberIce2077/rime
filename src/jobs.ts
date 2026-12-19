// Shell commands for the main model's bash tool (provider-neutral). Each command runs in its own process group, so a
// time-out or Esc stops everything it started: before (2026-12-15), only `bash` was killed and a `kamal deploy | tail`
// kept running in the background while the model, told only "Command failed", started two more deploys.
// Background jobs (watchers, deploys, converters, 2026-12-15, asked: "like Claude, 30+ minutes"): started and left
// running across turns; the model reads their new output or stops them with the job tool, and Ryosanki says when one ends.
// A job writes to a file in ~/.ryosanki/jobs/ (not a pipe to Ryosanki), so it can outlive Ryosanki: at exit the user may leave jobs
// running (E-A, 2026-12-15), and the next Ryosanki in that folder attaches to them again.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { HOME } from './home.ts'

export const BASH_TIMEOUT = 120_000 // a command's default time
export const BASH_MAX = 600_000 // the longest a command may ask for; longer runs go in the background
const JOB_KEEP = 4 << 20 // a job keeps the last 4 MB of its output (a watcher runs for hours)

// stderr joins stdout in the shell, so the output reads in the order it was printed.
const start = (command: string, cwd: string) => spawn('bash', ['-c', `exec 2>&1\n${command}`], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
// The whole group: SIGTERM, then SIGKILL a few seconds later for whatever ignored it.
function killGroup(pid: number) {
  const kill = (sig: NodeJS.Signals) => { try { process.kill(-pid, sig) } catch {} }
  kill('SIGTERM')
  setTimeout(() => kill('SIGKILL'), 3000).unref()
}
const ending = (code: number | null, sig: NodeJS.Signals | null) => (code ? `\n[exited (exit ${code})]` : sig ? `\n[exited (signal ${sig})]` : '')

// A command that sends keys to whatever app is in front (2026-12-17: the model's `osascript … key code 53` landed in
// Ryosanki's terminal as an Esc and stopped its own turn). While one runs, Esc doesn't stop the turn (main.ts).
export const KEYS_TO_FRONT = /System Events[\s\S]*\b(key code|keystroke)\b|\b(cliclick|xdotool)\b/
let keying = 0 // such commands running
export const sendingKeys = () => keying > 0
// A command in the foreground: its output, with how it ended when not cleanly.
export const run = (command: string, cwd: string, signal: AbortSignal, ms = BASH_TIMEOUT) =>
  new Promise<string>(done => {
    const keys = KEYS_TO_FRONT.test(command)
    if (keys) keying++
    const c = start(command, cwd)
    let out = ''
    let why = ''
    let finished = false
    const finish = (tail: string) => {
      if (finished) return
      finished = true
      if (keys) keying--
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      done(stripVTControlCharacters(out).trimEnd() + tail)
    }
    // A daemon it started may keep the pipes open after the kill: answer anyway.
    const stop = (reason: string) => void (why ||= reason, killGroup(c.pid!), setTimeout(() => finish(`\n[${why}]`), 3000).unref())
    const timer = setTimeout(() => stop(`timed out after ${ms / 1000} s: the command and everything it started were stopped. For a long command give a longer timeout, or run it in the background`), ms)
    const onAbort = () => stop('interrupted by the user: the command and everything it started were stopped')
    signal.addEventListener('abort', onAbort, { once: true })
    c.stdout!.on('data', d => (out += d))
    c.on('error', e => finish(`\n[could not start: ${e.message}]`))
    c.on('close', (code, sig) => finish(why ? `\n[${why}]` : ending(code, sig)))
  })

// Where jobs write (tests point it at a temporary folder: never the user's ~/.ryosanki).
let dir = join(HOME, 'jobs')
export const setJobsDir = (d: string) => void (dir = d)
const LEFT = () => join(dir, 'left.json') // jobs left running at exit, by folder
type Left = { project: string; pid: number; command: string; what?: string; started: number; log: string }

// what: the model's few words for the user (the panel's title); lines: every line it printed (out keeps only the last
// JOB_KEEP, read from the log as it grows); by: who stopped it (the user, the model); left: kept running at exit.
type Job = { id: number; pid: number; command: string; what?: string; started: number; log: string; size: number; out: string; lines: number; read: number; ended?: { at: number; how: string; code?: number | null }; told?: boolean; by?: 'user' | 'model'; left?: boolean; poll?: NodeJS.Timeout }
// A change to a job, for the chat (main.ts): started by the main model, ended or failed by itself (away: while Ryosanki was
// closed), stopped (by the user or the main model), attached (left running last time and found again).
export type JobEvent = { kind: 'started' | 'ended' | 'failed' | 'stopped' | 'attached'; id: number; title: string; command: string; ms: number; exit: string; by?: 'user' | 'model'; away?: boolean }
const jobs = new Map<number, Job>()
let changed = (_: JobEvent) => {}
export const onJobChange = (f: (e: JobEvent) => void) => void (changed = f)

const age = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`)
const status = (j: Job) => (j.ended ? `ended ${j.ended.how}` : `running ${age(Date.now() - j.started)}`)
const title = (j: Job) => j.what ?? j.command.split('\n')[0]
const exitOf = (j: Job) => (j.ended?.code != null ? String(j.ended.code) : '—')
const event = (j: Job, kind: JobEvent['kind'], more: Partial<JobEvent> = {}) =>
  changed({ kind, id: j.id, title: title(j), command: j.command, ms: (j.ended?.at ?? Date.now()) - j.started, exit: exitOf(j), ...(j.by && { by: j.by }), ...more })
const alive = (pid: number) => { try { return process.kill(pid, 0) } catch { return false } }
// The exit code the shell wrote on its way out (a job Ryosanki didn't start, or one that ended while Ryosanki was closed).
const codeFile = (log: string) => log.replace(/\.log$/, '.exit')
// When it ended: the time the shell wrote that file (Ryosanki may notice much later).
const saved = (log: string) => {
  try { const c = readFileSync(codeFile(log), 'utf8').trim(); return { code: c ? Number(c) : null, at: statSync(codeFile(log)).mtimeMs } } catch { return { code: null, at: Date.now() } }
}

// What the log gained since the last look: kept in out (the last JOB_KEEP), lines counted.
function sync(j: Job) {
  let fd: number
  try { fd = openSync(j.log, 'r') } catch { return }
  try {
    const size = fstatSync(fd).size
    if (size <= j.size) return
    const buf = Buffer.alloc(size - j.size)
    readSync(fd, buf, 0, buf.length, j.size)
    j.size = size
    const text = buf.toString()
    j.out += text
    j.lines += text.split('\n').length - 1
    if (j.out.length > JOB_KEEP) (j.read = Math.max(0, j.read - (j.out.length - JOB_KEEP))), (j.out = j.out.slice(-JOB_KEEP))
  } finally {
    closeSync(fd)
  }
}

function end(j: Job, code: number | null, away = false, at = Date.now()) {
  if (j.ended) return
  clearInterval(j.poll)
  sync(j)
  j.ended = { at, how: j.by ? `(stopped by the ${j.by === 'user' ? 'user' : 'main model'})` : code === null ? '(exit unknown)' : `(exit ${code})`, code }
  event(j, j.by ? 'stopped' : code === 0 || code === null ? 'ended' : 'failed', away ? { away } : {})
}
const add = (j: Omit<Job, 'id' | 'size' | 'out' | 'lines' | 'read'>) => {
  const job: Job = { ...j, id: jobs.size + 1, size: 0, out: '', lines: 0, read: 0 }
  jobs.set(job.id, job)
  return job
}

export function startJob(command: string, cwd: string, what?: string) {
  mkdirSync(dir, { recursive: true })
  const log = join(dir, `${Date.now()}-${process.pid}-${jobs.size + 1}.log`)
  const fd = openSync(log, 'a')
  // The shell saves its exit code next to the log, so it's known even if Ryosanki has gone (trap EXIT also runs on exit N).
  const c = spawn('bash', ['-c', `trap 'printf %s $? > "${codeFile(log)}"' EXIT\n${command}`], { cwd, detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  const j = add({ pid: c.pid ?? 0, command, ...(what?.trim() && { what: what.trim() }), started: Date.now(), log })
  c.on('error', e => ((j.ended = { at: Date.now(), how: `(could not start: ${e.message})`, code: null }), event(j, 'failed')))
  c.on('exit', code => end(j, code))
  c.unref() // a job left running doesn't keep Ryosanki from exiting
  event(j, 'started')
  return `started job ${j.id} in the background. Read its output or stop it with the job tool; Ryosanki tells you when it ends.`
}

// What the job printed since the last read (stop: end it first), with its status.
export function readJob(id: number, stop = false) {
  const j = jobs.get(id)
  if (!j) throw new Error(`no job ${id}${jobs.size ? `; jobs: ${[...jobs.keys()].join(', ')}` : ''}`)
  if (stop) stopJob(id, 'model')
  sync(j)
  const fresh = stripVTControlCharacters(j.out.slice(j.read)).trimEnd()
  j.read = j.out.length
  return `job ${j.id} · ${stop && !j.ended ? 'stopping' : status(j)} · ${j.command}\n${fresh || '(no new output)'}`
}

// Ends a running job and everything it started (the jobs panel's X, the job tool's stop).
export function stopJob(id: number, by: 'user' | 'model' = 'user') {
  const j = jobs.get(id)
  if (!j || j.ended) return
  j.by ??= by
  killGroup(j.pid)
}

// The jobs panel's view (it doesn't move the model's place in the output): state, time, exit, the last lines.
export type JobView = { id: number; title: string; command: string; state: 'run' | 'ok' | 'fail' | 'stop'; ms: number; exit: string; lines: number; tail: (n: number) => string[] }
export const listJobs = (): JobView[] =>
  [...jobs.values()].map(j => {
    sync(j)
    return {
      id: j.id,
      title: title(j),
      command: j.command,
      state: !j.ended ? 'run' : j.by ? 'stop' : j.ended.code === 0 || j.ended.code === null ? 'ok' : 'fail',
      ms: (j.ended?.at ?? Date.now()) - j.started,
      exit: exitOf(j),
      lines: j.lines,
      tail: n => { const text = stripVTControlCharacters(j.out).trimEnd(); return text ? text.split('\n').slice(-n) : [] },
    }
  })

// For the next message: jobs still running and jobs that ended since the last one (each said once).
export function jobsNote() {
  const list = [...jobs.values()].filter(j => !j.ended || !j.told)
  list.forEach(j => j.ended && (j.told = true))
  return list.length ? `# Background jobs (read or stop them with the job tool)\n${list.map(j => `job ${j.id} · ${status(j)} · ${j.what ? `${j.what}: ` : ''}${j.command.split('\n')[0].slice(0, 120)}`).join('\n')}` : ''
}

// 放置 at exit: the running jobs stay up after Ryosanki, listed for the next Ryosanki in this folder.
const readLeft = (): Left[] => { try { return JSON.parse(readFileSync(LEFT(), 'utf8')) } catch { return [] } }
export function leaveJobs(project: string) {
  const running = [...jobs.values()].filter(j => !j.ended)
  running.forEach(j => (j.left = true))
  mkdirSync(dir, { recursive: true })
  writeFileSync(LEFT(), JSON.stringify([...readLeft(), ...running.map(j => ({ project, pid: j.pid, command: j.command, what: j.what, started: j.started, log: j.log }))]))
  return running.length
}
// Files of Ryosanki instances that are gone and weren't left running (a dying job's shell writes its exit code after Ryosanki cleaned
// up): a log is named <time>-<Ryosanki's pid>-<n>, so another Ryosanki still open keeps its own.
function sweep(left: Left[]) {
  const keep = new Set(left.flatMap(l => [l.log, codeFile(l.log)]))
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const pid = Number(name.match(/^\d+-(\d+)-\d+\.(log|exit)$/)?.[1])
    if (pid && pid !== process.pid && !alive(pid) && !keep.has(join(dir, name))) try { rmSync(join(dir, name)) } catch {}
  }
}
// At start: this folder's jobs left running last time come back (attached, watched until they end); the ones that
// ended meanwhile come back ended, with the code their shell saved.
export function attachJobs(project: string) {
  const all = readLeft()
  sweep(all)
  const mine = all.filter(l => l.project === project)
  if (!mine.length) return
  writeFileSync(LEFT(), JSON.stringify(all.filter(l => l.project !== project)))
  for (const l of mine) {
    const j = add({ pid: l.pid, command: l.command, ...(l.what && { what: l.what }), started: l.started, log: l.log })
    if (!alive(l.pid)) { const s = saved(l.log); end(j, s.code, true, s.at); continue }
    event(j, 'attached')
    j.poll = setInterval(() => { if (!alive(j.pid)) { const s = saved(j.log); end(j, s.code, false, s.at) } }, 2000)
    j.poll.unref()
  }
}

// Closing the terminal window (SIGHUP) or a kill (SIGTERM) would end Ryosanki without its exit handlers, leaving every job
// running for good (found 2026-12-15 testing the exit box): exit normally instead, so they run.
for (const sig of ['SIGHUP', 'SIGTERM'] as const) process.on(sig, () => process.exit(128 + constants.signals[sig]))
// Ryosanki is exiting: jobs not left running end with it (like Claude Code's background shells), and their logs go.
process.on('exit', () =>
  jobs.forEach(j => {
    if (j.left) return
    if (!j.ended) try { process.kill(-j.pid, 'SIGTERM') } catch {}
    for (const f of [j.log, codeFile(j.log)]) if (existsSync(f)) try { rmSync(f) } catch {}
  }),
)
