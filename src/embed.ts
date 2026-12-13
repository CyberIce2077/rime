// Rime's local models, through node-llama-cpp, each in a child process forked on demand. Native and GPU memory
// only comes back when a process exits (DECISIONS.md, round 4), so Rime itself stays at ~40MB.
// - Search child: bge-small-en-v1.5 (embeddings for hybrid search) and Qwen3-Reranker-0.6B (scores the turns
//   automatic retrieval found, 0–1); exits after a minute idle.
// - Summary child: MiniCPM5-2B writes one line per finished turn, in the background; exits when idle 10 s
//   (2.1GB, so it never lingers next to the search child).
// Both exit as soon as Rime does. This file is the client functions Rime imports, and the child when run as main.
import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

// A model file: pinned to one revision on Hugging Face and checked against its SHA-256.
type ModelFile = { file: string; url: string; sha256: string }
const dir = join(homedir(), '.rime', 'models')
const hf = (repo: string, rev: string, name: string, sha256: string): ModelFile => ({ file: join(dir, name), url: `https://huggingface.co/${repo}/resolve/${rev}/${name}`, sha256 })
export const MODEL = 'bge-small-en-v1.5-q8_0'
// bge-small-en-v1.5 (MIT, BAAI), 37MB.
export const EMBEDDER = hf('CompendiumLabs/bge-small-en-v1.5-gguf', 'd32f8c040ea3b516330eeb75b72bcc2d3a780ab7', `${MODEL}.gguf`, 'ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514')
// Qwen3-Reranker-0.6B (Apache-2.0), Q8_0, 639MB: picked in the test round of 2026-12-12 (DECISIONS.md).
export const RERANKER = hf('giladgd/Qwen3-Reranker-0.6B-GGUF', 'dfad7d6a83064e655eadb0c7f049d3f68a51d823', 'Qwen3-Reranker-0.6B.Q8_0.gguf', '6ab9a9c52869c92f39414839a0e5ffebf2fc2f5259d60e46811aacbe54217e3f')
// MiniCPM5-2B (Apache-2.0, OpenBMB), Q4_K_M, 1.6GB: the best one-line turn summaries in the same test round.
export const SUMMARIZER = hf('openbmb/MiniCPM5-2B-GGUF', '8ad02b786ab81e33d465e1c80562640c55ab2877', 'MiniCPM5-2B-Q4_K_M.gguf', 'ec2d5801640099e97d8d7e8003ad4d81f336e757811f03a26173dddf386602fd')
export const MODEL_FILE = EMBEDDER.file
export const has = (m: ModelFile) => existsSync(m.file)
export const hasModel = () => has(EMBEDDER)

// Download a model when it's missing. Streams to a temporary file and renames it only once the checksum
// matches, so an interrupted or wrong download never leaves a model behind.
export async function download(url = EMBEDDER.url, sha256 = EMBEDDER.sha256, file = EMBEDDER.file) {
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
export const fetchModel = (m: ModelFile) => download(m.url, m.sha256, m.file)

const QUERY = 'Represent this sentence for searching relevant passages: ' // bge: for queries only

// Words over 100 characters (minified JSON, long URLs) become one placeholder: the tokenizer bge was
// trained with turns them into a single unknown token, llama.cpp into hundreds of pieces. Keyword search
// still indexes the full text. Only the first 254 tokens are embedded, so 4,000 characters is plenty.
export const clean = (text: string) => text.replace(/\S{101,}/g, '…').slice(0, 4000)

type Request = { kind: 'embed'; texts: string[] } | { kind: 'rank'; query: string; texts: string[] } | { kind: 'summary'; text: string }

// A child process that answers one request at a time (a search waits for at most one turn of backfill).
function worker(role: 'search' | 'summary') {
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
const summary = worker('summary')

export const embed = (texts: string[], query = false) => search.call<Int8Array[]>({ kind: 'embed', texts: texts.map(t => (query ? QUERY : '') + clean(t)) })
// How well each text answers the query, 0–1 (the reranker's probability of "yes").
export const rank = (query: string, texts: string[]) => search.call<number[]>({ kind: 'rank', query, texts })
export const summarize = (text: string) => summary.call<string>({ kind: 'summary', text })
export const stop = () => (search.stop(), summary.stop())

if (import.meta.main) {
  const role = process.argv[2]
  // Not awaited here: the message listener below must be set before anything loads, or the request sent right
  // after the fork is missed.
  const lib = import('node-llama-cpp')
  const llama = lib.then(({ getLlama, LlamaLogLevel }) => getLlama({ build: 'never', logLevel: LlamaLogLevel.error }))
  // Each model loads on its first request (a session that never retrieves never loads the reranker).
  const once = <T>(f: () => Promise<T>) => {
    let p: Promise<T> | undefined
    return () => (p ??= f())
  }
  const embedder = once(async () => {
    const model = await (await llama).loadModel({ modelPath: EMBEDDER.file })
    return { model, ctx: await model.createEmbeddingContext({ contextSize: 300 }) }
  })
  const ranker = once(async () => (await (await llama).loadModel({ modelPath: RERANKER.file })).createRankingContext({ contextSize: 1024 }))
  const chat = once(async () => {
    const model = await (await llama).loadModel({ modelPath: SUMMARIZER.file })
    return new (await lib).LlamaChatSession({ contextSequence: (await model.createContext({ contextSize: 4096 })).getSequence() })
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
    rank: async (r: { query: string; texts: string[] }) => (await ranker()).rankAll(r.query, r.texts),
    async summary(r: { text: string }) {
      const session = await chat()
      session.resetChatHistory()
      // The instruction after the turn: with it first, the 2B model summarized only the last request it read (a
      // message sent during the turn) and wrote "no files involved" when there were none (tested on the user's
      // real turns, 2026-12-13).
      const prompt = `${r.text}\n\nSummarize the turn above in one line (at most 30 words): what the user asked for (all of it) and what was done, naming the files it touched. Output only the line.`
      const line = await session.prompt(prompt, { temperature: 0, maxTokens: 80, budgets: { thoughtTokens: 0 } })
      return line.replace(/<think>[\s\S]*?<\/think>/g, '').trim().split('\n')[0].replace(/^["'`]|["'`]$/g, '')
    },
  }
  const IDLE_MS = role === 'summary' ? 10_000 : 60_000
  let idle: NodeJS.Timeout | undefined
  const arm = () => (clearTimeout(idle), (idle = setTimeout(() => process.exit(0), IDLE_MS)))
  process.on('disconnect', () => process.exit(0)) // Rime exited: never keep running after it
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
