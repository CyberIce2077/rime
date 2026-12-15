import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { jobsNote, listJobs, onJobEnd, readJob, run, startJob, stopJob } from './jobs.ts'

const dir = mkdtempSync(join(tmpdir(), 'rime-jobs-'))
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

test('a background job: new output on each read, said when it ends, stopped on request', async () => {
  const ends: string[] = []
  onJobEnd(j => ends.push(`${j.id} ${j.how}`))
  assert.match(startJob('echo one; sleep 0.3; echo two', dir), /started job 1/)
  await sleep(100)
  assert.match(readJob(1), /running .*\none$/)
  await sleep(400)
  assert.match(readJob(1), /ended \(exit 0\) .*\ntwo$/)
  assert.deepEqual(ends, ['1 (exit 0)'])
  assert.match(jobsNote(), /job 1 · ended \(exit 0\)/)
  assert.equal(jobsNote(), '') // an ended job is listed once
  startJob(pipeline('j.pid'), dir)
  await sleep(200)
  assert.match(jobsNote(), /job 2 · running/)
  assert.match(readJob(2, true), /job 2 · stopping/)
  await sleep(300)
  assert.equal(alive(Number(readFileSync(join(dir, 'j.pid'), 'utf8'))), false)
  assert.equal(ends.length, 2)
  assert.throws(() => readJob(9), /no job 9/)
})

test('the jobs panel view: title, state, exit, the last lines; stopped by the user is said as such', async () => {
  const ends: string[] = []
  onJobEnd(j => ends.push(`${j.id} ${j.by ?? ''} ${j.how}`))
  const n = listJobs().length
  startJob('printf "a\\nb\\nc\\n"; exit 2', dir, 'Count to three')
  startJob('sleep 30', dir)
  await sleep(300)
  const [failed, running] = listJobs().slice(n)
  assert.deepEqual([failed.title, failed.state, failed.exit, failed.lines, failed.tail(2)], ['Count to three', 'fail', '2', 3, ['b', 'c']])
  assert.deepEqual([running.title, running.state, running.exit, running.tail(5)], ['sleep 30', 'run', '—', []])
  stopJob(running.id)
  await sleep(300)
  assert.equal(listJobs().at(-1)!.state, 'stop')
  assert.equal(ends.at(-1), `${running.id} user (stopped by the user)`)
})
