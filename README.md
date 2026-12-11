# Rime

A coding CLI that never runs out of context.

The harness owns memory; the model is stateless. Every call is assembled fresh from a small system prompt, a state file (goal, plan, decisions, done/todo), the last few turns, and later, snippets retrieved from the full history. Tool output is capped before the model sees it. The full history stays on disk and is never sent back whole.

## 0.0.4: prototype

A demo backend with canned replies; no model is called. It shows the context assembly working: what each call sends stays small while the full history grows.

Full screen like Claude Code: the conversation on top, the input pinned to the bottom, the mouse wheel scrolls the conversation. `/` opens the command menu above the input (↑/↓ to pick, Tab to complete, Enter to run, Esc to clear). The only command is `/exit`. Exiting brings the terminal back exactly as it was.

A project is the folder you start `rime` in, like Claude Code. Everything goes into one SQLite database, `~/.rime/rime.db`: the conversations (saved after each reply, full-text search across sessions and projects), the project memory (decisions and facts every session in the folder sees) and each session's task state (goal, plan, done, todo), with every update kept as history. Nothing lands in the project's repo. On exit Rime prints how to resume.

```sh
npm install
npm link              # puts `rime` on your PATH
rime                  # new session
rime --resume [id]    # resume a session, the most recent one if no id
```

Needs Node 24+ (runs TypeScript directly). Try `run the tests`, `read the config`, `remember we use SQLite` (project memory), `todo add search` (task state); the line under each reply shows what the next call would send vs the full history.

`npm test` runs the tests, `npm run check` type-checks.

## Next

- Claude through the Agent SDK: one step per call, Rime owns the history
- A local model (llama.cpp) as the fallback when the usage limit is hit
- A `recall` tool on top of the search index, and importing old Claude Code transcripts into it
