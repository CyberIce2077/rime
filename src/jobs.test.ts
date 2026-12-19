import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { attachJobs, jobsNote, leaveJobs, listJobs, onJobChange, readJob, run, sendingKeys, setJobsDir, KEYS_TO_FRONT, startJob, stopJob, type JobEvent } from './jobs.ts'

const dir = mkdtempSync(join(tmpdir(), 'ryosanki-jobs-'))
setJobsDir(join(dir, 'jobs')) // never the user's ~/.ryosanki
const events: string[] = []
onJobChange((e: JobEvent) => events.push(`${e.id} ${e.kind}${e.by ? ` by ${e.by}` : ''}${e.away ? ' away' : ''} exit ${e.exit}`))
const alive = (pid: number) => { try { return process.kill(pid, 0) } catch { return false } }
// A pipeline like `kamal deploy | tail`: the child writes its pid, then runs long.
const pipeline = (file: string) => `sh -c 'echo $$ > ${file}; exec sleep 30' | cat`

test('a time-out stops the command and everything it started, and says so', async () => {
  const out = await run(pipeline('t.pid'), dir, new AbortController().signal, 300)
  assert.match(out, /timed out after 0.3 s: the command and everything it started were stopped/)
  await sleep(200)
  assert.equal(alive(Number(readFileSync(join(dir, 't.pid'), 'utf8'))), false)
})

test('Esc stops the whole command too', async () => {
  const abort = new AbortController()
  setTimeout(() => abort.abort(), 300)
  assert.match(await run(pipeline('a.pid'), dir, abort.signal), /interrupted by the user/)
  await sleep(200)
  assert.equal(alive(Number(readFileSync(join(dir, 'a.pid'), 'utf8'))), false)
})

test('a plain command: output in order, the exit code when it fails', async () => {
  assert.equal(await run('echo a; echo b >&2; echo c', dir, new AbortController().signal), 'a\nb\nc')
  assert.equal(await run('echo x; exit 3', dir, new AbortController().signal), 'x\n[exited (exit 3)]')
})

test('a background job: started, new output on each read, ended, listed once, stopped on request', async () => {
  events.length = 0
  assert.match(startJob('echo one; sleep 0.4; echo two', dir), /started job 1/)
  await sleep(200)
  assert.match(readJob(1), /running .*\none$/)
  await sleep(500)
  assert.match(readJob(1), /ended \(exit 0\) .*\ntwo$/)
  assert.match(jobsNote(), /job 1 · ended \(exit 0\)/)
  assert.equal(jobsNote(), '') // an ended job is listed once
  startJob(pipeline('j.pid'), dir)
  await sleep(300)
  assert.match(jobsNote(), /job 2 · running/)
  assert.match(readJob(2, true), /job 2 · stopping/)
  await sleep(400)
  assert.equal(alive(Number(readFileSync(join(dir, 'j.pid'), 'utf8'))), false)
  assert.deepEqual(events, ['1 started exit —', '1 ended exit 0', '2 started exit —', '2 stopped by model exit —'])
  assert.throws(() => readJob(9), /no job 9/)
})

test('the jobs panel view: title, state, exit, the last lines; stopped by the user', async () => {
  events.length = 0
  const n = listJobs().length
  startJob('printf "a\\nb\\nc\\n"; exit 2', dir, 'Count to three')
  startJob('sleep 30', dir)
  await sleep(400)
  const [failed, running] = listJobs().slice(n)
  assert.deepEqual([failed.title, failed.state, failed.exit, failed.lines, failed.tail(2)], ['Count to three', 'fail', '2', 3, ['b', 'c']])
  assert.deepEqual([running.title, running.state, running.exit, running.tail(5)], ['sleep 30', 'run', '—', []])
  stopJob(running.id)
  await sleep(400)
  assert.equal(listJobs().at(-1)!.state, 'stop')
  assert.deepEqual(events.slice(-2), [`${failed.id} failed exit 2`, `${running.id} stopped by user exit —`])
})

test('left running at exit: the next Ryosanki in that folder attaches, and hears how it ended (even while away)', async () => {
  events.length = 0
  startJob('sleep 0.3; exit 4', dir, 'Ends while away')
  startJob(pipeline('l.pid'), dir, 'Still running')
  await sleep(100)
  assert.equal(leaveJobs('/projects/a'), 2)
  const left = JSON.parse(readFileSync(join(dir, 'jobs', 'left.json'), 'utf8'))
  assert.deepEqual(left.map((l: { project: string; what: string }) => `${l.project} ${l.what}`), ['/projects/a Ends while away', '/projects/a Still running'])
  writeFileSync(join(dir, 'jobs', 'left.json'), JSON.stringify([...left, { ...left[0], project: '/projects/b' }]))
  await sleep(600) // the first one ends (its shell saves exit 4); as if Ryosanki had been closed meanwhile
  events.length = 0
  attachJobs('/projects/a')
  const back = listJobs().slice(-2)
  assert.deepEqual(back.map(j => `${j.title} ${j.state} ${j.exit}`), ['Ends while away fail 4', 'Still running run —'])
  assert.deepEqual(events.map(e => e.replace(/^\d+ /, '')), ['failed away exit 4', 'attached exit —'])
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'jobs', 'left.json'), 'utf8')).map((l: { project: string }) => l.project), ['/projects/b']) // other folders' jobs stay
  stopJob(back[1].id)
  await sleep(2600) // an attached job is watched every 2 s
  assert.equal(alive(Number(readFileSync(join(dir, 'l.pid'), 'utf8'))), false)
  assert.match(events.at(-1)!, /stopped by user/)
})

test('closing the window (SIGHUP) still stops the jobs', async () => {
  const { spawn } = await import('node:child_process')
  const script = `import { setJobsDir, startJob } from ${JSON.stringify(new URL('./jobs.ts', import.meta.url).pathname)}
setJobsDir(${JSON.stringify(join(dir, 'jobs-hup'))}); startJob(${JSON.stringify(pipeline('h.pid'))}, ${JSON.stringify(dir)}); setInterval(() => {}, 1000)`
  const ryosanki = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' })
  await sleep(800)
  const job = Number(readFileSync(join(dir, 'h.pid'), 'utf8'))
  assert.equal(alive(job), true)
  ryosanki.kill('SIGHUP')
  await sleep(500)
  assert.equal(alive(job), false)
})

test('at start, leftovers of Ryosanki instances that are gone are swept; left-running jobs and live Ryosanki instances keep theirs', () => {
  const jobs = join(dir, 'jobs-sweep')
  setJobsDir(jobs)
  mkdirSync(jobs, { recursive: true })
  const gone = 999_999 // no such process
  for (const f of [`1-${gone}-1.exit`, `1-${gone}-2.log`, `1-${process.ppid}-1.log`, 'left.json']) writeFileSync(join(jobs, f), f === 'left.json' ? JSON.stringify([{ project: '/elsewhere', pid: gone, command: 'x', started: 1, log: join(jobs, `1-${gone}-2.log`) }]) : '')
  attachJobs('/here')
  assert.deepEqual(['1', '2', 'p'].map(k => existsSync(join(jobs, k === '1' ? `1-${gone}-1.exit` : k === '2' ? `1-${gone}-2.log` : `1-${process.ppid}-1.log`))), [false, true, true])
  setJobsDir(join(dir, 'jobs'))
})

test('a command that sends keys to the front app is known while it runs (the 警告 KEYS box holds keys back)', async () => {
  assert.ok(KEYS_TO_FRONT.test(`osascript -e 'tell application "System Events" to key code 53'`))
  assert.ok(KEYS_TO_FRONT.test(`osascript -e 'tell application "System Events" to keystroke "a"'`))
  assert.ok(!KEYS_TO_FRONT.test(`osascript -e 'tell application "System Events" to tell process "Notes" to click menu bar item 1 of menu bar 2'`))
  const running = run('sleep 0.3 # cliclick', tmpdir(), new AbortController().signal)
  assert.equal(sendingKeys(), true)
  await running
  assert.equal(sendingKeys(), false)
})
