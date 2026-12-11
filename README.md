# Rime

A coding CLI that never runs out of context.

The harness owns memory; the model is stateless. Every call is assembled fresh from a small system prompt, a state file (goal, plan, decisions, done/todo), the last few turns, and later, snippets retrieved from the full history. Tool output is capped before the model sees it. The full history stays on disk and is never sent back whole.

## 0.0.2: prototype

A demo backend with canned replies; no model is called. It shows the context assembly working: what each call sends stays small while the full history grows.

The input stays pinned below the output, and `/` opens a command menu (↑/↓ to pick, Tab to complete, Enter to run, Esc to clear).

```sh
npm install
npm start
```

Needs Node 24+ (runs TypeScript directly). Try `run the tests`, `read the config`, `remember we use SQLite`, then `/prompt` to see exactly what the next call would send.

`npm test` runs the tests, `npm run check` type-checks.

## Next

- Claude through the Agent SDK: one step per call, Rime owns the history
- A local model (llama.cpp) as the fallback when the usage limit is hit
- History in SQLite, and a `recall` tool to search it
