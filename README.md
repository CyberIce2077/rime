# Rime

A coding CLI that never runs out of context.

The harness owns memory; the model is stateless. Every call is assembled fresh from a small system prompt, a state file (goal, plan, decisions, done/todo), the last few turns, and later, snippets retrieved from the full history. Tool output is capped before the model sees it. The full history stays on disk and is never sent back whole.

## 0.0.11: prototype

A demo backend with canned replies; no model is called. It shows the context assembly working: what each call sends stays small while the full history grows.

Full screen like Claude Code: the conversation on top, the input pinned to the bottom, the mouse wheel scrolls the conversation. `/` opens the command menu above the input (↑/↓ to pick, Tab to complete, Enter to run, Esc to clear). The only command is `/exit`. Drag to select text (double-click for a word, triple-click for a line, drag past the top or bottom to scroll); letting go copies it to the clipboard. Exiting brings the terminal back exactly as it was.

Orange on black, with EVA-02 red for what's live. The line under the input starts with Rime's state (`待機` standby, `審議中` and a running timer while responding); right-aligned above the input, `SYNC` shows how much of the history the next call doesn't have to resend. Errors carry a `警告` (warning) badge. Each session is an episode of its folder: resuming one opens with its title card (`第参話` = the folder's third session), and the picker lists sessions by episode.

A project is the folder you start `rime` in, like Claude Code. Everything goes into one SQLite database, `~/.rime/rime.db`: the conversations (saved after each reply, full-text search across sessions and projects), the project memory (decisions and facts every session in the folder sees) and each session's task state (goal, plan, done, todo), with every update kept as history. Nothing lands in the project's repo. On exit Rime prints how to resume.

Search is hybrid: keywords (SQLite FTS5, good at exact tokens like error codes and paths) and meaning (a small local embedding model, good at other wordings), merged by rank. Each turn is embedded right after it's saved, and older turns are filled in while Rime is open. The model runs in a child process that exits after a minute idle and always with Rime, so Rime itself stays small. The vectors live in the same database ([sqlite-vec](https://github.com/asg017/sqlite-vec)). On first run (or if it's missing) Rime downloads the model, [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) (37MB, MIT), to `~/.rime/models/` in the background and checks its SHA-256; until then, or when offline, search is keywords only.

```sh
npm install
npm link              # puts `rime` on your PATH
rime                  # new session
rime --resume [id]    # resume a session (the short id from the header works); no id opens a picker like Claude Code's
```

Needs Node 24+ (runs TypeScript directly). Try `run the tests`, `read the config`, `remember we use SQLite` (project memory), `todo add search` (task state), `recall where do we keep the data?` (search every session); the line under each reply shows what the next call would send vs the full history.

`npm test` runs the tests, `npm run check` type-checks.

## Next

- Claude through the Agent SDK: one step per call, Rime owns the history
- A local model (llama.cpp) as the fallback when the usage limit is hit
- A `recall` tool for the model on top of the hybrid search, and importing old Claude Code transcripts into it
