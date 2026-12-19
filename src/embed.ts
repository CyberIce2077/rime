// Ryosanki's local models, through node-llama-cpp, each in a child process forked on demand. Native and GPU memory
// only comes back when a process exits (DECISIONS.md, round 4), so Ryosanki itself stays at ~40MB.
// - Search child: bge-small-en-v1.5 (embeddings for hybrid search); exits after a minute idle.
//   (The reranker, Qwen3-Reranker-0.6B, and the summary model, MiniCPM5-2B, were replaced by Haiku on 2026-12-13:
//   pickRelevant() and summarize() in claude.ts.)
// It exits as soon as Ryosanki does. This file is the client functions Ryosanki imports, and the child when run as main.
import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { HOME } from './home.ts'

// A model file: pinned to one revision on Hugging Face and checked against its SHA-256.
type ModelFile = { file: string; url: string; sha256: string }
const dir = join(HOME, 'models')
const hf = (repo: string, rev: string, name: string, sha256: string): ModelFile => ({ file: join(dir, name), url: `https://huggingface.co/${repo}/resolve/${rev}/${name}`, sha256 })
export const MODEL = 'bge-small-en-v1.5-q8_0'
// bge-small-en-v1.5 (MIT, BAAI), 37MB.
export const EMBEDDER = hf('CompendiumLabs/bge-small-en-v1.5-gguf', 'd32f8c040ea3b516330eeb75b72bcc2d3a780ab7', `${MODEL}.gguf`, 'ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514')
export const MODEL_FILE = EMBEDDER.file
export const has = (m: ModelFile) => existsSync(m.file)
export const hasModel = () => has(EMBEDDER)

// Download a model when it's missing. Streams to a temporary file and renames it only once the checksum
// matches, so an interrupted or wrong download never leaves a model behind.
export async function download(url = EMBEDDER.url, sha256 = EMBEDDER.sha256, file = EMBEDDER.file) {
  mkdirSync(dirname(file), { recursive: true })
  const part = `${file}.${process.pid}.part` // per process: two Ryosanki instances starting at once don't collide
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
export const fetchModel = (m: ModelFile) => download(m.url, m.sha256, m.file)

const QUERY = 'Represent this sentence for searching relevant passages: ' // bge: for queries only

// Words over 100 characters (minified JSON, long URLs) become one placeholder: the tokenizer bge was
// trained with turns them into a single unknown token, llama.cpp into hundreds of pieces. Keyword search
// still indexes the full text. Only the first 254 tokens are embedded, so 4,000 characters is plenty.
export const clean = (text: string) => text.replace(/\S{101,}/g, '…').slice(0, 4000)

type Request = { kind: 'embed'; texts: string[] }

// A child process that answers one request at a time (a search waits for at most one turn of backfill).
function worker(role: 'search') {
  let child: ChildProcess | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const call = <T>(req: Request) => {
    const run = () =>
      new Promise<T>((resolve, reject) => {
        if (!child) {
          const c = (child = fork(fileURLToPath(import.meta.url), [role], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' }))
          c.on('exit', () => child === c && (child = undefined))
        }
        const c = child
        const done = (r: { ok: T } | { error: string }) => (c.off('exit', fail), 'ok' in r ? resolve(r.ok) : reject(new Error(r.error)))
        const fail = () => (c.off('message', done), reject(new Error(`${role} model exited`)))
        c.once('message', done).once('exit', fail)
        c.send(req)
      })
    const p = queue.then(run, run)
    queue = p.catch(() => {})
    return p
  }
  return { call, stop: () => child?.kill() }
}

const search = worker('search')

export const embed = (texts: string[], query = false) => search.call<Int8Array[]>({ kind: 'embed', texts: texts.map(t => (query ? QUERY : '') + clean(t)) })
export const stop = () => search.stop()

if (import.meta.main) {
  const role = process.argv[2]
  // Not awaited here: the message listener below must be set before anything loads, or the request sent right
  // after the fork is missed.
  const llama = import('node-llama-cpp').then(({ getLlama, LlamaLogLevel }) => getLlama({ build: 'never', logLevel: LlamaLogLevel.error }))
  const once = <T>(f: () => Promise<T>) => {
    let p: Promise<T> | undefined
    return () => (p ??= f())
  }
  const embedder = once(async () => {
    const model = await (await llama).loadModel({ modelPath: EMBEDDER.file })
    return { model, ctx: await model.createEmbeddingContext({ contextSize: 300 }) }
  })
  const handle = {
    async embed(r: { texts: string[] }) {
      const { model, ctx } = await embedder()
      const vecs = []
      for (const t of r.texts) {
        const v = (await ctx.getEmbeddingFor(model.tokenize(t).slice(0, 254))).vector // + CLS and SEP = 256
        const norm = Math.hypot(...v) || 1
        // Unit vectors peak around ±0.57 on bge-small, so ×200 keeps the int8 range; cosine ignores the scale.
        vecs.push(Int8Array.from(v, x => Math.max(-127, Math.min(127, Math.round((x / norm) * 200)))))
      }
      return vecs
    },
  }
  const IDLE_MS = 60_000
  let idle: NodeJS.Timeout | undefined
  const arm = () => (clearTimeout(idle), (idle = setTimeout(() => process.exit(0), IDLE_MS)))
  process.on('disconnect', () => process.exit(0)) // Ryosanki exited: never keep running after it
  process.on('message', async (req: Request) => {
    clearTimeout(idle)
    try {
      process.send!({ ok: await (handle[req.kind] as (r: Request) => Promise<unknown>)(req) })
    } catch (e) {
      process.send!({ error: (e as Error).message })
    }
    arm()
  })
  arm()
}
