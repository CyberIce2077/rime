// Embeddings for hybrid search: bge-small-en-v1.5 (q8_0 GGUF) through node-llama-cpp, in a child process
// forked on demand. Native and GPU memory only comes back when a process exits (DECISIONS.md, round 4),
// so the child exits after a minute idle, or as soon as Rime exits, and Rime itself stays at ~40MB.
// This file is both: the client functions Rime imports, and the child when run as the main module.
import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

export const MODEL = 'bge-small-en-v1.5-q8_0'
export const MODEL_FILE = join(homedir(), '.rime', 'models', `${MODEL}.gguf`)
export const hasModel = () => existsSync(MODEL_FILE)
// bge-small-en-v1.5 (MIT, BAAI) as GGUF, pinned to one revision and checked against its SHA-256.
const MODEL_URL = `https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/d32f8c040ea3b516330eeb75b72bcc2d3a780ab7/${MODEL}.gguf`
const MODEL_SHA256 = 'ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514'

// Download the model (37MB) when it's missing. Streams to a temporary file and renames it only once the
// checksum matches, so an interrupted or wrong download never leaves a model behind.
export async function download(url = MODEL_URL, sha256 = MODEL_SHA256, file = MODEL_FILE) {
  mkdirSync(dirname(file), { recursive: true })
  const part = `${file}.${process.pid}.part` // per process: two Rimes starting at once don't collide
  try {
    const res = await fetch(url)
    if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`)
    const hash = createHash('sha256')
    await pipeline(res.body, async function* (chunks) {
      for await (const c of chunks) yield (hash.update(c), c)
    }, createWriteStream(part))
    if (hash.digest('hex') !== sha256) throw new Error('download failed: checksum mismatch')
    renameSync(part, file)
  } finally {
    rmSync(part, { force: true })
  }
}
const QUERY = 'Represent this sentence for searching relevant passages: ' // bge: for queries only
const IDLE_MS = 60_000

// Words over 100 characters (minified JSON, long URLs) become one placeholder: the tokenizer bge was
// trained with turns them into a single unknown token, llama.cpp into hundreds of pieces. Keyword search
// still indexes the full text. Only the first 254 tokens are embedded, so 4,000 characters is plenty.
export const clean = (text: string) => text.replace(/\S{101,}/g, '…').slice(0, 4000)

let child: ChildProcess | undefined
let queue: Promise<unknown> = Promise.resolve()

// Whether the model is in memory, for the hint under the input: loading (forked, no reply yet), ready, off.
export type EmbedderState = 'off' | 'loading' | 'ready'
let state: EmbedderState = 'off'
let watcher = (_: EmbedderState) => {}
export const watch = (fn: (s: EmbedderState) => void) => void (watcher = fn)
const set = (s: EmbedderState) => s !== state && watcher((state = s))

// One request at a time (one turn's pieces, or one query), so a search waits for at most one turn of backfill.
export function embed(texts: string[], query = false): Promise<Int8Array[]> {
  const run = () =>
    new Promise<Int8Array[]>((resolve, reject) => {
      if (!child) {
        const c = (child = fork(fileURLToPath(import.meta.url), { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' }))
        c.on('exit', () => child === c && ((child = undefined), set('off')))
        set('loading')
      }
      const c = child
      const done = (vecs: Int8Array[]) => (c.off('exit', fail), set('ready'), resolve(vecs))
      const fail = () => (c.off('message', done), reject(new Error('embedder exited')))
      c.once('message', done).once('exit', fail)
      c.send(texts.map(t => (query ? QUERY : '') + clean(t)))
    })
  const p = queue.then(run, run)
  queue = p.catch(() => {})
  return p
}

export const stop = () => child?.kill()

if (import.meta.main) {
  // Listen before loading, so the request sent right after the fork isn't missed.
  const ready = (async () => {
    const { getLlama, LlamaLogLevel } = await import('node-llama-cpp')
    const llama = await getLlama({ build: 'never', logLevel: LlamaLogLevel.error })
    const model = await llama.loadModel({ modelPath: MODEL_FILE })
    return { model, ctx: await model.createEmbeddingContext({ contextSize: 300 }) }
  })()
  let idle: NodeJS.Timeout | undefined
  const arm = () => (clearTimeout(idle), (idle = setTimeout(() => process.exit(0), IDLE_MS)))
  process.on('disconnect', () => process.exit(0)) // Rime exited: never keep running after it
  process.on('message', async (texts: string[]) => {
    clearTimeout(idle)
    const { model, ctx } = await ready
    const vecs = []
    for (const t of texts) {
      const v = (await ctx.getEmbeddingFor(model.tokenize(t).slice(0, 254))).vector // + CLS and SEP = 256
      const norm = Math.hypot(...v) || 1
      // Unit vectors peak around ±0.57 on bge-small, so ×200 keeps the int8 range; cosine ignores the scale.
      vecs.push(Int8Array.from(v, x => Math.max(-127, Math.min(127, Math.round((x / norm) * 200)))))
    }
    process.send!(vecs)
    arm()
  })
  arm()
}
