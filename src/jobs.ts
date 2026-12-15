// Shell commands for the main model's bash tool (provider-neutral). Each command runs in its own process group, so a
// time-out or Esc stops everything it started: before (2026-12-15), only `bash` was killed and a `kamal deploy | tail`
// kept running in the background while the model, told only "Command failed", started two more deploys.
// Background jobs (watchers, deploys, converters, 2026-12-15, asked: "like Claude, 30+ minutes"): started and left
// running across turns; the model reads their new output or stops them with the job tool, and Rime says when one ends.
import { spawn, type ChildProcess } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

export const BASH_TIMEOUT = 120_000 // a command's default time
export const BASH_MAX = 600_000 // the longest a command may ask for; longer runs go in the background
const JOB_KEEP = 4 << 20 // a job keeps the last 4 MB of its output (a watcher runs for hours)

// stderr joins stdout in the shell, so the output reads in the order it was printed.
const start = (command: string, cwd: string) => spawn('bash', ['-c', `exec 2>&1\n${command}`], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
// The whole group: SIGTERM, then SIGKILL a few seconds later for whatever ignored it.
function killGroup(c: ChildProcess) {
  const kill = (sig: NodeJS.Signals) => { try { process.kill(-c.pid!, sig) } catch {} }
  kill('SIGTERM')
  setTimeout(() => kill('SIGKILL'), 3000).unref()
}
const ending = (code: number | null, sig: NodeJS.Signals | null) => (code ? `\n[exited (exit ${code})]` : sig ? `\n[exited (signal ${sig})]` : '')

// A command in the foreground: its output, with how it ended when not cleanly.
export const run = (command: string, cwd: string, signal: AbortSignal, ms = BASH_TIMEOUT) =>
  new Promise<string>(done => {
    const c = start(command, cwd)
    let out = ''
    let why = ''
    let finished = false
    const finish = (tail: string) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      done(stripVTControlCharacters(out).trimEnd() + tail)
    }
    // A daemon it started may keep the pipes open after the kill: answer anyway.
    const stop = (reason: string) => void (why ||= reason, killGroup(c), setTimeout(() => finish(`\n[${why}]`), 3000).unref())
    const timer = setTimeout(() => stop(`timed out after ${ms / 1000} s: the command and everything it started were stopped. For a long command give a longer timeout, or run it in the background`), ms)
    const onAbort = () => stop('interrupted by the user: the command and everything it started were stopped')
    signal.addEventListener('abort', onAbort, { once: true })
    c.stdout!.on('data', d => (out += d))
    c.on('error', e => finish(`\n[could not start: ${e.message}]`))
    c.on('close', (code, sig) => finish(why ? `\n[${why}]` : ending(code, sig)))
  })

type Job = { id: number; command: string; started: number; out: string; read: number; child: ChildProcess; ended?: { at: number; how: string }; told?: boolean }
const jobs = new Map<number, Job>()
let ended = (_: { id: number; command: string; how: string }) => {}
// Called when a job ends (main.ts tells the user and the main model).
export const onJobEnd = (f: (j: { id: number; command: string; how: string }) => void) => void (ended = f)

const age = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`)
const status = (j: Job) => (j.ended ? `ended ${j.ended.how}` : `running ${age(Date.now() - j.started)}`)

export function startJob(command: string, cwd: string) {
  const c = start(command, cwd)
  const j: Job = { id: jobs.size + 1, command, started: Date.now(), out: '', read: 0, child: c }
  jobs.set(j.id, j)
  const add = (d: Buffer) => {
    j.out += d
    if (j.out.length > JOB_KEEP) (j.read = Math.max(0, j.read - (j.out.length - JOB_KEEP))), (j.out = j.out.slice(-JOB_KEEP))
  }
  c.stdout!.on('data', add)
  const end = (how: string) => void (j.ended || ((j.ended = { at: Date.now(), how }), ended({ id: j.id, command: j.command, how })))
  c.on('error', e => end(`(could not start: ${e.message})`))
  c.on('exit', (code, sig) => end(code === 0 ? '(exit 0)' : code !== null ? `(exit ${code})` : `(signal ${sig})`))
  return `started job ${j.id} in the background. Read its output or stop it with the job tool; Rime tells you when it ends.`
}

// What the job printed since the last read (stop: end it first), with its status.
export function readJob(id: number, stop = false) {
  const j = jobs.get(id)
  if (!j) throw new Error(`no job ${id}${jobs.size ? `; jobs: ${[...jobs.keys()].join(', ')}` : ''}`)
  if (stop && !j.ended) killGroup(j.child)
  const fresh = stripVTControlCharacters(j.out.slice(j.read)).trimEnd()
  j.read = j.out.length
  return `job ${j.id} · ${stop && !j.ended ? 'stopping' : status(j)} · ${j.command}\n${fresh || '(no new output)'}`
}

// For the next message: jobs still running and jobs that ended since the last one (each said once).
export function jobsNote() {
  const list = [...jobs.values()].filter(j => !j.ended || !j.told)
  list.forEach(j => j.ended && (j.told = true))
  return list.length ? `# Background jobs (read or stop them with the job tool)\n${list.map(j => `job ${j.id} · ${status(j)} · ${j.command.split('\n')[0].slice(0, 120)}`).join('\n')}` : ''
}

// Rime is exiting: its jobs end with it (like Claude Code's background shells).
process.on('exit', () =>
  jobs.forEach(j => {
    if (!j.ended) try { process.kill(-j.child.pid!, 'SIGTERM') } catch {}
  }),
)
