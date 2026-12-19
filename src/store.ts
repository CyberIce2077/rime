// History store: one SQLite database for every project's sessions (node:sqlite, built into Node).
// Each turn is one transaction (crash-safe, no rewriting), tool output is kept in full under an id
// (the "handle" the model will page through), and a full-text index makes everything searchable.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters } from 'node:util'
import { getLoadablePath } from 'sqlite-vec'
import { cap, during, type ModelTokens, type Related, type Turn, type Usage } from './context.ts'

export type Session = { id: string; turns: Turn[] }
type ToolRow = Turn['tools'][number]
// episode: the session's number in its folder, oldest first, stored when it's saved (3 = the title card's 第参話)
export type SessionRow = { id: string; project: string; branch: string | null; title: string; updated: string; turns: number; bytes: number; episode: number }
// id: the turn's handle (`open turn <id>`); turn: its number in the session.
export type Hit = { id: number; project: string; session: string; turn: number; date: string; title: string; snippet: string }

// One short line per hit (~30 tokens), what the model reads when choosing which turn to open.
export const hitLine = (h: Hit) => `${h.date} · "${h.title.length > 40 ? h.title.slice(0, 39) + '…' : h.title}" · turn ${h.id} · ${h.snippet.replace(/\s+/g, ' ')}`

// Automatic retrieval's relevance gate without a model (test round 2026-12-12, DECISIONS.md): a turn is a
// candidate when its best cosine + 0.01 × its bm25 passes the cut. Scores per turn (the FTS row is the whole turn).
// cut: alone (≈34/40 answerable through, noise on ≈6–13/40 no-answer); loose: in front of the rerank model, which
// removes the noise, so more answers get through (a message with instructions in it scores lower).
export const GATE = { bm25: 0.01, cut: 0.72, loose: 0.66 }
export const gateScore = (c: { cos: number; bm: number }) => c.cos + GATE.bm25 * c.bm

// Common words left out of keyword queries (they match nearly everything).
const STOP = new Set('a an the and or of to in on for with is are was were be been it this that what which when where who why how did do does we i you our my me us at by from as about into than then so if not no can could should would will just'.split(' '))

export function openStore(file: string) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file, { allowExtension: true })
  // sqlite-vec has no build for some platforms (Windows arm64); search is then keyword only.
  let vectors = true
  try {
    db.loadExtension(getLoadablePath())
  } catch {
    vectors = false
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000; -- wait up to 5 s for another writer (Rails' default too)
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, project TEXT NOT NULL, started_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), n INTEGER NOT NULL,
      user TEXT NOT NULL, reply TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY, turn_id INTEGER NOT NULL REFERENCES turns(id),
      name TEXT NOT NULL, input TEXT NOT NULL, output TEXT NOT NULL);
    -- porter: English word stems, so "redirects" finds "redirect" and "redirected"
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(text, turn_id UNINDEXED, tokenize = 'porter unicode61');
    -- Project memory (session_id NULL: decisions and facts every session of the project sees) and
    -- each session's task state (goal, plan, done, todo). Every update is a new row: the newest is
    -- current, the older ones are its history.
    CREATE TABLE IF NOT EXISTS state (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, session_id TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL);
    -- Embedded pieces of a turn (message, reply, each tool output); its id is the row id in vectors.
    -- A turn without pieces is still to be embedded, so backfill resumes where it stopped.
    CREATE TABLE IF NOT EXISTS pieces (id INTEGER PRIMARY KEY, turn_id INTEGER NOT NULL REFERENCES turns(id), model TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pieces_turn ON pieces(turn_id);
    -- Ryosanki's own settings, for every project (the model picked with /model).
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Everything the conversation showed, as written (2026-12-15, the user: "everything in the ryosanki chat should go in
    -- the db"): commands and their output, approvals, answers, notices, replies. Resuming replays it; turns stay the
    -- model's context. md: the text is the model's markdown (styled when shown).
    CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, at TEXT NOT NULL, md INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_session ON chat(session_id, id);
  `)
  const getSetting = (key: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value
  const setSetting = (key: string, value: string) => void db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  // Added for the resume picker (name, branch: 0.0.5; episode: 0.0.11) and for real token counts (turns.tokens:
  // what the turn added to the context, from the backend); ALTER for databases made before (fails harmlessly once done).
  for (const column of ['sessions ADD COLUMN name TEXT', 'sessions ADD COLUMN branch TEXT', 'sessions ADD COLUMN episode INTEGER', 'turns ADD COLUMN tokens INTEGER', 'turns ADD COLUMN steps TEXT', 'turns ADD COLUMN usage TEXT', 'turns ADD COLUMN summary TEXT', 'turns ADD COLUMN meter TEXT', 'turns ADD COLUMN final TEXT']) {
    try {
      db.exec(`ALTER TABLE ${column}`)
    } catch {}
  }
  // episode: the session's number in its folder (3 = 第参話), set when it's saved. Sessions from before the
  // column are numbered once, oldest first. Each number appears once per folder (the index makes sure).
  db.exec(`
    UPDATE sessions SET episode = (SELECT count(*) FROM sessions e WHERE e.project = sessions.project
                                   AND (e.started_at, e.id) <= (sessions.started_at, sessions.id))
    WHERE episode IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS sessions_episode ON sessions(project, episode);
  `)
  if (vectors) db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS vectors USING vec0(project TEXT PARTITION KEY, embedding int8[384] distance_metric=cosine)')

  // session null = the project's memory; a session id = that session's task state.
  const setState = (project: string, session: string | null, text: string) =>
    void db.prepare('INSERT INTO state (project, session_id, text, created_at) VALUES (?, ?, ?, ?)').run(project, session, text, new Date().toISOString())
  const getState = (project: string, session: string | null) =>
    (
      db.prepare('SELECT text FROM state WHERE project = ? AND session_id IS ? ORDER BY id DESC LIMIT 1').get(project, session) as
        | { text: string }
        | undefined
    )?.text ?? ''

  // Save one turn; the session row is created with its first turn, so empty sessions leave nothing behind.
  // branch: the git branch the session started on, shown by the resume picker. The turn and its tool calls
  // get their ids (handles) set, so the last turns can name them right away.
  // A session exists from the first thing written in it (a command too), with the folder's next episode.
  const ensureSession = (sessionId: string, project: string, branch: string | undefined, now: string) =>
    void db.prepare(`INSERT OR IGNORE INTO sessions (id, project, started_at, branch, episode)
                     VALUES (?1, ?2, ?3, ?4, (SELECT coalesce(max(episode), 0) + 1 FROM sessions WHERE project = ?2))`).run(sessionId, project, now, branch ?? null)
  // The conversation as shown, appended in order (consecutive pieces of the same kind already joined by the caller).
  function addChat(sessionId: string, project: string, branch: string | undefined, pieces: { text: string; md: boolean }[]) {
    if (!pieces.length) return
    const now = new Date().toISOString()
    db.exec('BEGIN')
    try {
      ensureSession(sessionId, project, branch, now)
      const insert = db.prepare('INSERT INTO chat (session_id, at, md, text) VALUES (?, ?, ?, ?)')
      for (const p of pieces) insert.run(sessionId, now, p.md ? 1 : 0, p.text)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const chat = (sessionId: string) => db.prepare('SELECT md, text FROM chat WHERE session_id = ? ORDER BY id').all(sessionId).map(r => ({ md: !!(r as { md: number }).md, text: (r as { text: string }).text }))

  function saveTurn(sessionId: string, project: string, turn: Turn, branch?: string) {
    const now = new Date().toISOString()
    db.exec('BEGIN')
    try {
      // the folder's next episode: one past its highest (a gap left by a deleted session stays a gap)
      ensureSession(sessionId, project, branch, now)
      const n = (db.prepare('SELECT count(*) AS c FROM turns WHERE session_id = ?').get(sessionId) as { c: number }).c + 1
      const turnId = db
        .prepare('INSERT INTO turns (session_id, n, user, reply, final, created_at, tokens, steps, usage, meter) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(sessionId, n, turn.user, turn.reply, turn.final ?? null, now, turn.tokens ?? null, turn.steps?.length ? JSON.stringify(turn.steps) : null, turn.usage ? JSON.stringify(turn.usage) : null, turn.meter ? JSON.stringify(turn.meter) : null).lastInsertRowid
      const call = db.prepare('INSERT INTO tool_calls (turn_id, name, input, output) VALUES (?, ?, ?, ?)')
      const ids = turn.tools.map(t => Number(call.run(turnId, t.name, t.input, t.output).lastInsertRowid))
      // Thinking summaries are searchable too (recall can find what the main model was weighing).
      const text = [turn.user, turn.reply, ...turn.tools.flatMap(t => [t.input, t.output]), ...(turn.steps ?? []).flatMap(s => s.thought ?? s.said ?? [])].join('\n')
      db.prepare('INSERT INTO search (text, turn_id) VALUES (?, ?)').run(text, turnId)
      db.exec('COMMIT')
      turn.id = Number(turnId)
      turn.tools.forEach((t, i) => (t.id = ids[i]))
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }

  // A past turn ("turn 12": its message, each tool call with its output capped and handle, the reply) or a
  // tool output in full ("output 34"); undefined when there's no such handle.
  function open(handle: string) {
    const [, kind, id] = handle.match(/^(turn|output) #?(\d+)$/) ?? []
    if (kind === 'output') {
      const c = db.prepare('SELECT name, input, output FROM tool_calls WHERE id = ?').get(Number(id)) as ToolRow | undefined
      return c && `[${c.name} ${c.input}]\n${c.output}`
    }
    if (kind !== 'turn') return
    const t = db.prepare('SELECT user, reply, created_at, steps FROM turns WHERE id = ?').get(Number(id)) as { user: string; reply: string; created_at: string; steps: string | null } | undefined
    if (!t) return
    const calls = db.prepare('SELECT id, name, input, output FROM tool_calls WHERE turn_id = ? ORDER BY id').all(Number(id)) as (ToolRow & { id: number })[]
    return [`turn ${id} · ${t.created_at.slice(0, 10)}`, `user: ${t.user}`, ...during(t.steps ? JSON.parse(t.steps) : []), ...calls.map(c => `[${c.name} ${c.input}] (output ${c.id})\n${cap(c.output, 20, 20, c.id)}`), `assistant: ${t.reply}`].join('\n')
  }

  // Ids of the project's sessions that start with prefix, like a short git hash (the header shows 8
  // characters). At most 2: more than one means the prefix is too short.
  const matching = (project: string, prefix: string) =>
    (db.prepare('SELECT id FROM sessions WHERE substr(id, 1, length(?1)) = ?1 AND project = ?2 LIMIT 2').all(prefix, project) as { id: string }[]).map(r => r.id)

  // The project's session with this id, or its most recently used one when no id is given.
  function load(project: string, id?: string): Session | undefined {
    const row = (
      id
        ? db.prepare('SELECT id FROM sessions WHERE id = ? AND project = ?').get(id, project)
        : db.prepare(`SELECT s.id FROM sessions s WHERE s.project = ?
                      AND (EXISTS (SELECT 1 FROM turns WHERE session_id = s.id) OR EXISTS (SELECT 1 FROM chat WHERE session_id = s.id))
                      ORDER BY max(coalesce((SELECT max(created_at) FROM turns WHERE session_id = s.id), ''), coalesce((SELECT max(at) FROM chat WHERE session_id = s.id), '')) DESC LIMIT 1`).get(project)
    ) as { id: string } | undefined
    if (!row) return undefined
    const turns = db.prepare('SELECT id, user, reply, tokens, steps, usage, meter, summary FROM turns WHERE session_id = ? ORDER BY n').all(row.id) as {
      id: number
      user: string
      reply: string
      tokens: number | null
      steps: string | null
      usage: string | null
      summary: string | null
      meter: string | null
    }[]
    const calls = db.prepare('SELECT id, name, input, output FROM tool_calls WHERE turn_id = ? ORDER BY id')
    return {
      id: row.id,
      // node:sqlite rows have no prototype; spread them into plain objects
      turns: turns.map(t => ({
        user: t.user, reply: t.reply, tools: calls.all(t.id).map(c => ({ ...c })) as Turn['tools'], id: t.id,
        ...(t.tokens !== null && { tokens: t.tokens }), ...(t.steps && { steps: JSON.parse(t.steps) }), ...(t.usage && { usage: JSON.parse(t.usage) }), ...(t.meter && { meter: JSON.parse(t.meter) }), ...(t.summary && { summary: t.summary }),
      })),
    }
  }

  // Sessions for the resume picker, most recently used first: the name it was given (or its first
  // message), its branch, when it was last used, its turns and its size in bytes.
  // ponytail: sums every session's text on each call; keep a running size column if this gets slow
  function sessions(project?: string) {
    return db
      .prepare(
        `SELECT s.id, s.project, s.branch,
                coalesce(s.name, (SELECT user FROM turns WHERE session_id = s.id AND n = 1), (SELECT text FROM chat WHERE session_id = s.id ORDER BY id LIMIT 1)) AS title,
                max(coalesce(max(t.created_at), ''), coalesce((SELECT max(at) FROM chat WHERE session_id = s.id), '')) AS updated, count(t.id) AS turns,
                s.episode,
                coalesce(sum(length(CAST(t.user AS BLOB)) + length(CAST(t.reply AS BLOB)) +
                    coalesce((SELECT sum(length(CAST(input AS BLOB)) + length(CAST(output AS BLOB))) FROM tool_calls WHERE turn_id = t.id), 0)), 0) AS bytes
         FROM sessions s LEFT JOIN turns t ON t.session_id = s.id
         WHERE (? IS NULL OR s.project = ?) AND (t.id IS NOT NULL OR EXISTS (SELECT 1 FROM chat WHERE session_id = s.id))
         GROUP BY s.id ORDER BY updated DESC, max(t.id) DESC, s.rowid DESC`,
      )
      .all(project ?? null, project ?? null)
      .map(r => ({ ...r, title: stripVTControlCharacters(String((r as { title: string }).title ?? '')).split('\n').find(l => l.trim())?.replace(/^❯\s*/, '').trim() ?? '' })) as SessionRow[]
  }

  // One-line turn summaries (the small model, in the background): the session's turns without one, newest
  // first, as the text to summarize (message, the tools it ran, the end of the reply).
  function unsummarized(sessionId: string, limit: number) {
    const turns = db.prepare('SELECT id, user, reply, final, steps FROM turns WHERE session_id = ? AND summary IS NULL ORDER BY n DESC LIMIT ?').all(sessionId, limit) as { id: number; user: string; reply: string; final: string | null; steps: string | null }[]
    const calls = db.prepare('SELECT name, input FROM tool_calls WHERE turn_id = ? ORDER BY id')
    return turns.map(t => {
      const tools = (calls.all(t.id) as { name: string; input: string }[]).map(c => `${c.name} ${c.input.split('\n')[0].slice(0, 80)}`)
      return { id: t.id, text: `User: ${[t.user, ...during(t.steps ? JSON.parse(t.steps) : [])].join('\n').slice(0, 1500)}\n\n[tools: ${tools.join('; ') || 'none'}]\n\nAssistant (final reply): ${(t.final || t.reply).slice(-2500)}` }
    })
  }
  const setSummary = (turnId: number, summary: string) => void db.prepare('UPDATE turns SET summary = ? WHERE id = ?').run(summary, turnId)
  // Tokens spent on a turn after it was saved (its summary), added to its usage record (for /stats).
  const addModels = (turnId: number, models: ModelTokens[]) => {
    const row = db.prepare('SELECT usage FROM turns WHERE id = ?').get(turnId) as { usage: string | null } | undefined
    if (!row?.usage) return
    const u = JSON.parse(row.usage) as Usage
    db.prepare('UPDATE turns SET usage = ? WHERE id = ?').run(JSON.stringify({ ...u, models: [...(u.models ?? []), ...models] }), turnId)
  }

  const rename = (id: string, name: string) => void db.prepare('UPDATE sessions SET name = ? WHERE id = ?').run(name, id)

  // Turns not embedded yet, newest first (a new turn before the backfill), as the texts to embed.
  function unembedded(limit: number) {
    const turns = db.prepare(`SELECT id, user, reply FROM turns t WHERE NOT EXISTS (SELECT 1 FROM pieces WHERE turn_id = t.id) ORDER BY id DESC LIMIT ?`).all(limit) as {
      id: number
      user: string
      reply: string
    }[]
    const calls = db.prepare('SELECT name, input, output FROM tool_calls WHERE turn_id = ? ORDER BY id')
    return turns.map(t => ({
      id: t.id,
      texts: [t.user, t.reply, ...(calls.all(t.id) as ToolRow[]).map(c => `${c.name} ${c.input}\n${c.output}`)].filter(x => x.trim()),
    }))
  }

  // How many turns are still to embed (shown under the input while indexing).
  const unembeddedCount = () => (db.prepare('SELECT count(*) AS c FROM turns t WHERE NOT EXISTS (SELECT 1 FROM pieces WHERE turn_id = t.id)').get() as { c: number }).c

  // One vector per text of unembedded(); skipped if another Ryosanki process got there first.
  function saveVectors(turnId: number, vecs: Int8Array[], model: string) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const { project } = db.prepare('SELECT s.project FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.id = ?').get(turnId) as { project: string }
      if (!db.prepare('SELECT 1 FROM pieces WHERE turn_id = ?').get(turnId)) {
        const piece = db.prepare('INSERT INTO pieces (turn_id, model) VALUES (?, ?)')
        const vec = db.prepare('INSERT INTO vectors (rowid, project, embedding) VALUES (?, ?, vec_int8(?))')
        for (const v of vecs) vec.run(BigInt(piece.run(turnId, model).lastInsertRowid), project, v)
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }

  // Hybrid search over messages, replies and tool output, best match first. Basis for the recall tool and
  // automatic retrieval. Keywords (FTS5: exact tokens like error codes and paths) and, given the query's vector,
  // meaning (sqlite-vec: other wordings), merged by weighted reciprocal rank fusion: Σ w / (60 + rank), vectors
  // ×3, which the embedding tests found best (DECISIONS.md). Per turn also its best cosine and bm25 (the gate).
  function rank(query: string, project?: string, vector?: Int8Array) {
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].filter(w => w.length > 1 && !STOP.has(w))
    const keyword = words.length
      ? (db
          .prepare(
            `SELECT search.turn_id AS id, snippet(search, 0, '[', ']', '…', 12) AS snippet, bm25(search) AS b
             FROM search JOIN turns t ON t.id = search.turn_id JOIN sessions s ON s.id = t.session_id
             WHERE search MATCH ? AND (? IS NULL OR s.project = ?) ORDER BY rank LIMIT 50`,
          )
          .all(words.map(w => `"${w}"`).join(' OR '), project ?? null, project ?? null) as { id: number; snippet: string; b: number }[])
      : []
    const meaning =
      vector && vectors
        ? (db
            .prepare(
              `SELECT p.turn_id AS id, v.distance FROM vectors v JOIN pieces p ON p.id = v.rowid
               WHERE v.embedding MATCH vec_int8(?) AND k = 50 ${project ? 'AND v.project = ?' : ''} ORDER BY v.distance`,
            )
            .all(...(project ? [vector, project] : [vector])) as { id: number; distance: number }[])
        : []
    const score = new Map<number, number>()
    const add = (ids: number[], w: number) => [...new Set(ids)].forEach((id, i) => score.set(id, (score.get(id) ?? 0) + w / (61 + i)))
    add(keyword.map(r => r.id), 1)
    add(meaning.map(r => r.id), 3)
    const cos = new Map<number, number>(), bm = new Map<number, number>(), snippets = new Map<number, string>()
    for (const r of meaning.toReversed()) cos.set(r.id, 1 - r.distance) // the best piece's wins
    for (const r of keyword) bm.set(r.id, -r.b), snippets.set(r.id, r.snippet)
    return [...score.keys()]
      .sort((a, b) => score.get(b)! - score.get(a)!)
      .map(id => ({ id, cos: cos.get(id) ?? 0, bm: bm.get(id) ?? 0, snippet: snippets.get(id) }))
  }

  const turnRow = db.prepare(
    `SELECT s.project, t.session_id AS session, t.n AS turn, substr(t.created_at, 1, 10) AS date, t.user, t.reply,
            (SELECT user FROM turns WHERE session_id = t.session_id AND n = 1) AS title
     FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.id = ?`,
  )
  type TurnRow = Omit<Hit, 'id' | 'snippet'> & { user: string; reply: string }

  // Each hit carries its date and session title (the session's first message) so a model can pick cheaply.
  function search(query: string, project?: string, limit = 10, vector?: Int8Array): Hit[] {
    return rank(query, project, vector)
      .slice(0, limit)
      .map(({ id, snippet }) => {
        const { user, reply, ...h } = turnRow.get(id) as TurnRow
        // a hit found by meaning alone has no keyword snippet: show the start of its message instead
        return { id, ...h, snippet: snippet ?? (user.length > 80 ? user.slice(0, 79) + '…' : user) }
      })
  }

  // Automatic retrieval: this project's turns that pass the gate (cut), best first, at most limit, minus the
  // ones already in the prompt (exclude: the last turns' ids), with their scores for a re-ranker.
  function related(query: string, project: string, vector: Int8Array | undefined, exclude: number[] = [], limit = 20, cut = GATE.cut) {
    const skip = new Set(exclude)
    return rank(query, project, vector)
      .filter(c => !skip.has(c.id) && gateScore(c) >= cut)
      .slice(0, limit)
      .map(c => {
        const { date, title, user, reply } = turnRow.get(c.id) as TurnRow
        return { id: c.id, date, title, user, reply, score: gateScore(c) } satisfies Related & { score: number }
      })
  }

  return { saveTurn, addChat, chat, open, unsummarized, setSummary, addModels, matching, load, sessions, rename, search, rank, related, unembedded, unembeddedCount, saveVectors, vectors, setState, getState, getSetting, setSetting, close: () => db.close() }
}
