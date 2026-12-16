import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { listTasks, MAX_RUNNING, onTaskChange, startTask, stopTask, taskAnswer, type TaskCtl, type TaskEvent } from './tasks.ts'

const events: string[] = []
onTaskChange((e: TaskEvent) => events.push(`${e.id} ${e.kind}${e.by ? ` by ${e.by}` : ''}`))
// A runner that takes ms, records one step and shows what it does, or fails, and ends early when stopped.
const runner = (ms: number, fail = false) => async (ctl: TaskCtl) => {
  ctl.step('解析', 'READ src/a.ts')
  ctl.live('探索', 'GREP Invoice')
  await new Promise<void>(done => { const t = setTimeout(done, ms); ctl.signal.addEventListener('abort', () => (clearTimeout(t), done())) })
  return ctl.signal.aborted ? { answer: 'helper stopped (interrupted)', tokens: 10, failed: true } : { answer: fail ? 'helper failed: no access' : `answer ${ctl.id}`, tokens: 1200, failed: fail }
}
const task = (title: string, ms: number, fail = false) => startTask({ who: 'EXPLORE', title, brief: 'find it', model: 'HAIKU 5.5', run: runner(ms, fail) })

test('helpers run in the background, MAX_RUNNING at once, the rest queued and started in turn', async () => {
  assert.equal(MAX_RUNNING, 3)
  for (let i = 1; i <= 4; i++) assert.match(task(`task ${i}`, 200), i < 4 ? /^started helper \d+ in the background\./ : /queued: 3 already running/)
  await sleep(50)
  const now = listTasks()
  assert.deepEqual(now.map(t => t.state), ['run', 'run', 'run', 'wait'])
  assert.deepEqual([now[0].steps.map(s => `${s.kanji} ${s.text}`), now[0].now?.text, now[0].model], [['解析 READ src/a.ts'], 'GREP Invoice', 'HAIKU 5.5'])
  await sleep(250) // the first three end; the fourth starts
  assert.deepEqual(listTasks().map(t => t.state), ['ok', 'ok', 'ok', 'run'])
  assert.equal(taskAnswer(1), 'answer 1')
  assert.equal(listTasks()[0].tokens, 1200)
  await sleep(250)
  assert.deepEqual(events, ['1 started', '2 started', '3 started', '4 started', '1 ended', '2 ended', '3 ended', '4 ended'])
})

test('X stops a running helper (stopped, not failed) and a queued one before it starts; a failure says so', async () => {
  events.length = 0
  const ids = ['a', 'b', 'c', 'd'].map(t => Number(task(t, t === 'c' ? 50 : 5000, t === 'c').match(/helper (\d+)/)![1]))
  stopTask(ids[3]) // queued
  stopTask(ids[0]) // running
  await sleep(150)
  const byId = (id: number) => listTasks().find(t => t.id === id)!
  assert.deepEqual(ids.map(id => byId(id).state), ['stop', 'run', 'fail', 'stop'])
  assert.equal(byId(ids[3]).answer, 'stopped before it started')
  assert.ok(events.includes(`${ids[0]} stopped by user`) && events.includes(`${ids[3]} stopped by user`) && events.includes(`${ids[2]} failed`))
  stopTask(ids[1])
  await sleep(50)
})

test('stopping a queued helper never lets a 4th run; a STARTED event can tell queued from running', async () => {
  const states: string[] = []
  onTaskChange((e: TaskEvent) => e.kind === 'started' && states.push(listTasks().find(t => t.id === e.id)!.state))
  const ids = ['a', 'b', 'c', 'd', 'e'].map(t => Number(task(t, 5000).match(/helper (\d+)/)![1]))
  assert.deepEqual(states, ['run', 'run', 'run', 'wait', 'wait'])
  stopTask(ids[3])
  assert.equal(listTasks().filter(t => t.state === 'run').length, 3)
  ids.forEach(stopTask)
  await sleep(50)
  onTaskChange((e: TaskEvent) => events.push(`${e.id} ${e.kind}${e.by ? ` by ${e.by}` : ''}`))
})
