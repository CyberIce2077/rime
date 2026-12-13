import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clean, download, embed, has, hasModel, rank, RERANKER, stop, summarize, SUMMARIZER } from './embed.ts'

test('clean replaces words over 100 characters', () => {
  assert.equal(clean(`a ${'x'.repeat(101)} b ${'y'.repeat(100)}`), `a … b ${'y'.repeat(100)}`)
})

// Loads the real model in a child process (~210MB while it runs).
test('the embedder child finds the closest meaning', { skip: !hasModel() && 'no embedding model in ~/.rime/models' }, async () => {
  const [login, db, query] = [
    ...(await embed(['the login page redirects to sign-in in a loop', 'we store sessions in SQLite with WAL'])),
    ...(await embed(['users get bounced back to the sign in screen'], true)),
  ]
  stop()
  assert.equal(login.length, 384)
  const cos = (a: Int8Array, b: Int8Array) => a.reduce((s, x, i) => s + x * b[i], 0) / Math.hypot(...a) / Math.hypot(...b)
  assert.ok(cos(query, login) > cos(query, db) + 0.1, `${cos(query, login)} vs ${cos(query, db)}`)
})

test('download keeps the file only when the checksum matches', async () => {
  const { createServer } = await import('node:http')
  const { createHash } = await import('node:crypto')
  const { existsSync, mkdtempSync, readdirSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const server = createServer((_, res) => res.end('model bytes')).listen(0)
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/m.gguf`
  const dir = mkdtempSync(`${tmpdir()}/rime-`)
  try {
    await assert.rejects(download(url, 'wrong', `${dir}/m.gguf`), /checksum/)
    assert.deepEqual(readdirSync(dir), []) // no model, no leftover part file
    await download(url, createHash('sha256').update('model bytes').digest('hex'), `${dir}/sub/m.gguf`)
    assert.equal(readFileSync(`${dir}/sub/m.gguf`, 'utf8'), 'model bytes')
    assert.ok(!existsSync(`${dir}/sub/m.gguf.${process.pid}.part`))
  } finally {
    server.close()
  }
})

// The real reranker in the search child (~1GB while it runs).
test('the reranker scores the turn that answers above the one that does not', { skip: !has(RERANKER) && 'no reranker in ~/.rime/models' }, async () => {
  const [yes, no] = await rank('why does the login page loop back to sign-in?', [
    'user: the login page keeps redirecting to sign-in\nassistant: The session cookie was set on the wrong domain; fixed in auth.ts.',
    'user: add a dark theme\nassistant: Added a dark palette to theme.css.',
  ])
  stop()
  assert.ok(yes > 0.5 && no < 0.1, `${yes} vs ${no}`)
})

// The real summary model in its own child (~2.1GB while it runs).
test('the summary model writes one line', { skip: !has(SUMMARIZER) && 'no summary model in ~/.rime/models' }, async () => {
  const line = await summarize('User: the login page keeps redirecting to sign-in\n\n[tools: read src/auth.ts; edit src/auth.ts]\n\nAssistant (final reply): The session cookie was set on the wrong domain. Fixed in src/auth.ts.')
  stop()
  assert.ok(line.length > 10 && line.length < 300 && !line.includes('\n'), line)
  assert.match(line, /cookie|auth|login/i)
})
