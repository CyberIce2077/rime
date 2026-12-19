import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addServer, configs, formQuestions, formResult, importClaude, needsToken, parseServerLine, parseToken, setEnv } from './mcp.ts'

test('importClaude copies Claude Code servers once, private, and never again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mcp-'))
  const [from, to] = [join(dir, 'claude.json'), join(dir, 'ryosanki', 'mcp.json')]
  writeFileSync(from, JSON.stringify({ mcpServers: { notes: { command: 'notes', args: ['mcp'] } }, projects: { '/a': { mcpServers: { sentry: { type: 'http', url: 'https://x' } } }, '/b': { allowedTools: [] } }, oauthAccount: { secret: 1 } }))
  assert.equal(importClaude(from, to), 2)
  assert.deepEqual(JSON.parse(readFileSync(to, 'utf8')), { mcpServers: { notes: { command: 'notes', args: ['mcp'] } }, projects: { '/a': { mcpServers: { sentry: { type: 'http', url: 'https://x' } } } } })
  assert.equal(statSync(to).mode & 0o777, 0o600)
  writeFileSync(from, JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
  assert.equal(importClaude(from, to), 0) // Ryosanki owns its file from then on
})

test('configs: user servers, then the folder entry, then the project file wins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mcp-'))
  const user = join(dir, 'mcp.json')
  const project = join(dir, 'p', '.ryosanki', 'mcp.json')
  writeFileSync(user, JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { command: 'b1' } }, projects: { '/p': { mcpServers: { b: { command: 'b2' } } } } }))
  mkdirSync(join(dir, 'p', '.ryosanki'), { recursive: true })
  writeFileSync(project, JSON.stringify({ mcpServers: { c: { command: 'c' } } }))
  const got = Object.fromEntries([...configs('/p', user, project)].map(([n, v]) => [n, `${v.source}:${v.config.command}`]))
  assert.deepEqual(got, { a: 'USER:a', b: 'PROJECT:b2', c: 'PROJECT:c' })
  assert.deepEqual([...configs('/elsewhere', user, join(dir, 'none.json')).keys()], ['a', 'b'])
})

test('parseToken: the bare token, NAME=token, or a snippet with the name; nothing else', () => {
  const tok = 'aB3_dE-fG7hIjKlMnOpQrStUvWxYz0123456789abc'
  for (const t of [tok, `PLAYWRIGHT_MCP_EXTENSION_TOKEN=${tok}`, `"env": { "PLAYWRIGHT_MCP_EXTENSION_TOKEN": "${tok}" }`, `{ env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: '${tok}' } }\n`])
    assert.equal(parseToken(t), tok, t)
  assert.equal(parseToken('hello world'), undefined)
  assert.equal(parseToken('PLAYWRIGHT_MCP_EXTENSION_TOKEN='), undefined)
})

test('needsToken and setEnv: the extension server without a token; saved in the file it came from, private', () => {
  const ext = { command: 'npx', args: ['-y', '@playwright/mcp@0.0.86', '--extension'] }
  assert.ok(needsToken(ext))
  assert.ok(!needsToken({ ...ext, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'x' } }) && !needsToken({ command: 'npx', args: ['@playwright/mcp'] }))
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mcp-'))
  const user = join(dir, 'mcp.json')
  writeFileSync(user, JSON.stringify({ mcpServers: { browser: ext, other: { command: 'o' } }, projects: { '/p': { mcpServers: { browser: { command: 'p' } } } } }))
  setEnv('browser', '/elsewhere', 'PLAYWRIGHT_MCP_EXTENSION_TOKEN', 't1', user, join(dir, 'none.json'))
  const j = JSON.parse(readFileSync(user, 'utf8'))
  assert.deepEqual(j.mcpServers.browser.env, { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 't1' })
  assert.equal(j.projects['/p'].mcpServers.browser.env, undefined) // the folder entry isn't this folder's
  setEnv('browser', '/p', 'K', 'v', user, join(dir, 'none.json'))
  assert.deepEqual(JSON.parse(readFileSync(user, 'utf8')).projects['/p'].mcpServers.browser.env, { K: 'v' }) // in /p, its own entry wins
  assert.equal(statSync(user).mode & 0o777, 0o600)
})

test('MCP forms: each field a question in the 質問 box, answers typed back; skipped required declines, talk cancels', () => {
  const form = {
    message: 'Where should the issue go?',
    requestedSchema: {
      properties: {
        team: { type: 'string', title: 'Team', oneOf: [{ const: 'con', title: 'CON' }, { const: 'ops', title: 'OPS' }] },
        points: { type: 'integer', description: 'Estimate' },
        notify: { type: 'boolean' },
        labels: { type: 'array', items: { enum: ['bug', 'ui'] } },
      },
      required: ['team'],
    },
  }
  const qs = formQuestions('linear', form)
  assert.deepEqual(qs.map(q => [q.from, q.header, q.options.map(o => o.label), !!q.multiSelect]), [['linear', 'Team', ['CON', 'OPS'], false], ['linear', 'points', [], false], ['linear', 'notify', ['Yes', 'No'], false], ['linear', 'labels', ['bug', 'ui'], true]])
  assert.equal(qs[0].question, 'Where should the issue go?')
  assert.deepEqual(formResult(form, [{ picked: ['OPS'] }, { picked: [], text: '3' }, { picked: ['No'] }, { picked: ['bug', 'ui'] }]), { action: 'accept', content: { team: 'ops', points: 3, notify: false, labels: ['bug', 'ui'] } })
  assert.deepEqual(formResult(form, [undefined, undefined, undefined, undefined]), { action: 'decline' }) // team is required
  assert.deepEqual(formResult(form, [{ picked: ['CON'] }, undefined, undefined, undefined]), { action: 'accept', content: { team: 'con' } })
  assert.deepEqual(formResult(form, [{ picked: [], talk: true }, undefined, undefined, undefined]), { action: 'cancel' })
  assert.deepEqual(formResult(form, [{ picked: ['CON'] }, { picked: [], cancel: true }, undefined, undefined]), { action: 'cancel' }) // Esc
  assert.deepEqual(formResult(form, [{ picked: ['CON'] }, { picked: [], text: 'lots' }, undefined, undefined]), { action: 'decline' }) // not a number
  assert.deepEqual(formResult(form, [{ picked: [], text: 'marketing' }, undefined, undefined, undefined]), { action: 'decline' }) // not a choice
  assert.deepEqual(formResult(form, [{ picked: [], text: 'ops' }, { picked: [], text: '3.5' }, undefined, undefined]), { action: 'decline' }) // not an integer
  assert.deepEqual(formResult(form, [{ picked: [], text: 'Ops' }, undefined, { picked: [], text: 'maybe' }, undefined]), { action: 'decline' }) // not a yes or no
  assert.deepEqual(formResult(form, [{ picked: [], text: 'Ops' }, undefined, { picked: [], text: 'yes' }, undefined]), { action: 'accept', content: { team: 'ops', notify: true } }) // typed choice, any case
})

test('parseServerLine: a command, a URL, a claude mcp add line or JSON, with a name to suggest', () => {
  const p = (t: string) => parseServerLine(t)
  assert.deepEqual(p('npx -y @playwright/mcp@latest'), { name: 'playwright', config: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] } })
  assert.deepEqual(p('uvx mcp-server-fetch'), { name: 'fetch', config: { command: 'uvx', args: ['mcp-server-fetch'] } })
  assert.equal(p('node /srv/notes-server.mjs')!.name, 'notes')
  assert.equal(p('python3 -m weather_mcp')!.name, 'weather_mcp'.replace('_', '-'))
  assert.deepEqual(p('https://mcp.linear.app/mcp'), { name: 'linear', config: { type: 'http', url: 'https://mcp.linear.app/mcp' } })
  assert.deepEqual(p('https://example.com/sse'), { name: 'example', config: { type: 'sse', url: 'https://example.com/sse' } })
  assert.deepEqual(p('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp'), { name: 'sentry', config: { type: 'http', url: 'https://mcp.sentry.dev/mcp' } })
  assert.deepEqual(p('claude mcp add notes -e KEY=a=b -- node "my server.js" --port 3'), { name: 'notes', config: { command: 'node', args: ['my server.js', '--port', '3'], env: { KEY: 'a=b' } } })
  assert.deepEqual(p('claude mcp add -t http api https://x.dev/mcp -H "Authorization: Bearer t"'), { name: 'api', config: { type: 'http', url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer t' } } })
  assert.deepEqual(p('{"mcpServers": {"docs": {"command": "docs-mcp"}}}'), { name: 'docs', config: { command: 'docs-mcp' } })
  assert.deepEqual(p('{"url": "https://mcp.example.org/mcp", "type": "http"}'), { name: 'example', config: { url: 'https://mcp.example.org/mcp', type: 'http' } })
  assert.equal(p(''), undefined)
  assert.equal(p('{not json'), undefined)
  assert.equal(p('claude mcp add onlyname'), undefined)
})

test('addServer: for all projects or this folder, private, never over an existing name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-mcp-'))
  const user = join(dir, 'mcp.json')
  addServer('notes', { command: 'notes' }, 'all', '/p', user)
  addServer('docs', { type: 'http', url: 'https://x' }, 'project', '/p', user)
  assert.deepEqual(JSON.parse(readFileSync(user, 'utf8')), { mcpServers: { notes: { command: 'notes' } }, projects: { '/p': { mcpServers: { docs: { type: 'http', url: 'https://x' } } } } })
  assert.equal(statSync(user).mode & 0o777, 0o600)
  assert.throws(() => addServer('notes', { command: 'x' }, 'all', '/p', user), /already there/)
})
