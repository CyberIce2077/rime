// Background helper tasks (provider-neutral; 2026-12-15, picked S-A P-B D-A C-A from docs/helpers-drafts.ts): the main
// model hands a whole task to a helper model (explore or ops) that works on its own while the user keeps talking, like
// Claude Code's background agents. Its steps show in the panel (D-A) like the main model's; when it ends, Ryosanki gives
// the main model its answer (main.ts). A task lives inside Ryosanki: it stops when Ryosanki exits.
export const MAX_RUNNING = 3 // at once; the rest wait as QUEUED (the default proposed with the drafts)

export type TaskStep = { kanji: string; text: string; ms: number }
// What a task's runner gets: record a finished step, show what it does now, and its stop signal.
// used: tokens of a step as it finishes, so a running helper shows its count (the final total replaces it at the end).
export type TaskCtl = { id: number; step: (kanji: string, text: string) => void; live: (kanji: string, text: string) => void; used: (tokens: number) => void; signal: AbortSignal }
type Task = {
  id: number; who: string; title: string; brief: string; model: string; queued: number; started?: number
  steps: TaskStep[]; last: number; now?: { kanji: string; text: string; since: number }; tokens: number
  ended?: { at: number; failed: boolean; answer: string }; by?: 'user'; abort: AbortController
  run: (ctl: TaskCtl) => Promise<{ answer: string; tokens: number; failed?: boolean }>
}
export type TaskEvent = { kind: 'started' | 'ended' | 'failed' | 'stopped'; id: number; who: string; title: string; ms: number; tokens: number; answer: string; by?: 'user' }
const tasks = new Map<number, Task>()
let changed = (_: TaskEvent) => {}
export const onTaskChange = (f: (e: TaskEvent) => void) => void (changed = f)
const event = (t: Task, kind: TaskEvent['kind']) =>
  changed({ kind, id: t.id, who: t.who, title: t.title, ms: (t.ended?.at ?? Date.now()) - (t.started ?? t.queued), tokens: t.tokens, answer: t.ended?.answer ?? '', ...(t.by && { by: t.by }) })
const running = () => [...tasks.values()].filter(t => t.started && !t.ended).length

function begin(t: Task) {
  t.started = t.last = Date.now()
  const ctl: TaskCtl = {
    id: t.id,
    step: (kanji, text) => {
      const now = Date.now()
      t.steps.push({ kanji, text, ms: now - t.last })
      t.last = now
      t.now = undefined
    },
    live: (kanji, text) => void (t.now = { kanji, text, since: Date.now() }),
    used: n => void (t.tokens += n),
    signal: t.abort.signal,
  }
  t.run(ctl).then(
    r => finish(t, r.answer, !!r.failed, r.tokens),
    e => finish(t, `helper failed: ${(e as Error).message}`, true, t.tokens),
  )
}
function finish(t: Task, answer: string, failed: boolean, tokens: number) {
  if (t.ended) return
  t.tokens = tokens
  t.now = undefined
  t.ended = { at: Date.now(), failed: failed && !t.by, answer }
  event(t, t.by ? 'stopped' : failed ? 'failed' : 'ended')
  // A queued task that's stopped never held a slot: only start the next when one is free (review, 2026-12-15).
  const next = [...tasks.values()].find(x => !x.started && !x.ended)
  if (next && running() < MAX_RUNNING) begin(next)
}

// who: the helper and its servers (EXPLORE, OPS · LINEAR); title: the main model's few words for the user.
export function startTask(o: { who: string; title: string; brief: string; model: string; run: Task['run'] }) {
  const t: Task = { ...o, id: tasks.size + 1, queued: Date.now(), steps: [], last: 0, tokens: 0, abort: new AbortController() }
  tasks.set(t.id, t)
  if (running() < MAX_RUNNING) begin(t)
  event(t, 'started') // after begin, so a line can tell a queued one from one that runs
  return `started helper ${t.id} in the background${t.started ? '' : ` (queued: ${MAX_RUNNING} already running)`}. Ryosanki gives you its answer when it's done; the user sees it in the background panel.`
}

// X in the panel: a queued one just goes; a running one is stopped (its runner sees the signal and ends).
export function stopTask(id: number) {
  const t = tasks.get(id)
  if (!t || t.ended) return
  t.by = 'user'
  t.abort.abort()
  if (!t.started) finish(t, 'stopped before it started', false, 0)
}

export const taskAnswer = (id: number) => tasks.get(id)?.ended?.answer

export type TaskView = {
  id: number; who: string; title: string; brief: string; model: string; state: 'wait' | 'run' | 'ok' | 'fail' | 'stop'
  ms: number; tokens: number; steps: TaskStep[]; now?: { kanji: string; text: string; ms: number }; answer?: string
}
export const listTasks = (): TaskView[] =>
  [...tasks.values()].map(t => ({
    id: t.id, who: t.who, title: t.title, brief: t.brief, model: t.model,
    state: !t.started && !t.ended ? 'wait' : !t.ended ? 'run' : t.by ? 'stop' : t.ended.failed ? 'fail' : 'ok',
    ms: t.started ? (t.ended?.at ?? Date.now()) - t.started : 0,
    tokens: t.tokens, steps: t.steps,
    ...(t.now && { now: { kanji: t.now.kanji, text: t.now.text, ms: Date.now() - t.now.since } }),
    ...(t.ended && { answer: t.ended.answer }),
  }))
