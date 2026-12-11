// History store: one SQLite database for every project's sessions (node:sqlite, built into Node).
// Each turn is one transaction (crash-safe, no rewriting), tool output is kept in full under an id
// (the "handle" the model will page through), and a full-text index makes everything searchable.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Turn } from './context.ts'

export type Session = { id: string; turns: Turn[] }
export type Hit = { project: string; session: string; turn: number; date: string; title: string; snippet: string }

// One short line per hit (~30 tokens), what the model reads when choosing which turn to open.
export const hitLine = (h: Hit) => `${h.date} · "${h.title.length > 40 ? h.title.slice(0, 39) + '…' : h.title}" · turn ${h.turn} · ${h.snippet.replace(/\s+/g, ' ')}`

export function openStore(file: string) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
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
  `)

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
  function saveTurn(sessionId: string, project: string, turn: Turn) {
    const now = new Date().toISOString()
    db.exec('BEGIN')
    try {
      db.prepare('INSERT OR IGNORE INTO sessions VALUES (?, ?, ?)').run(sessionId, project, now)
      const n = (db.prepare('SELECT count(*) AS c FROM turns WHERE session_id = ?').get(sessionId) as { c: number }).c + 1
      const turnId = db
        .prepare('INSERT INTO turns (session_id, n, user, reply, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, n, turn.user, turn.reply, now).lastInsertRowid
      const call = db.prepare('INSERT INTO tool_calls (turn_id, name, input, output) VALUES (?, ?, ?, ?)')
      for (const t of turn.tools) call.run(turnId, t.name, t.input, t.output)
      const text = [turn.user, turn.reply, ...turn.tools.flatMap(t => [t.input, t.output])].join('\n')
      db.prepare('INSERT INTO search (text, turn_id) VALUES (?, ?)').run(text, turnId)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }

  // The project's session with this id, or its most recently used one when no id is given.
  function load(project: string, id?: string): Session | undefined {
    const row = (
      id
        ? db.prepare('SELECT id FROM sessions WHERE id = ? AND project = ?').get(id, project)
        : db.prepare(`SELECT s.id FROM sessions s JOIN turns t ON t.session_id = s.id
                      WHERE s.project = ? ORDER BY t.id DESC LIMIT 1`).get(project)
    ) as { id: string } | undefined
    if (!row) return undefined
    const turns = db.prepare('SELECT id, user, reply FROM turns WHERE session_id = ? ORDER BY n').all(row.id) as {
      id: number
      user: string
      reply: string
    }[]
    const calls = db.prepare('SELECT name, input, output FROM tool_calls WHERE turn_id = ? ORDER BY id')
    return {
      id: row.id,
      // node:sqlite rows have no prototype; spread them into plain objects
      turns: turns.map(t => ({ user: t.user, reply: t.reply, tools: calls.all(t.id).map(c => ({ ...c })) as Turn['tools'] })),
    }
  }

  // Full-text search over messages, replies and tool output, best match first. Basis for the recall tool.
  // Each hit carries its date and session title (the session's first message) so a model can pick cheaply.
  function search(query: string, project?: string, limit = 10) {
    return db
      .prepare(
        `SELECT s.project, t.session_id AS session, t.n AS turn, substr(t.created_at, 1, 10) AS date,
                (SELECT user FROM turns WHERE session_id = t.session_id AND n = 1) AS title,
                snippet(search, 0, '[', ']', '…', 12) AS snippet
         FROM search JOIN turns t ON t.id = search.turn_id JOIN sessions s ON s.id = t.session_id
         WHERE search MATCH ? AND (? IS NULL OR s.project = ?) ORDER BY rank LIMIT ?`,
      )
      .all(query, project ?? null, project ?? null, limit) as Hit[]
  }

  return { saveTurn, load, search, setState, getState, close: () => db.close() }
}
