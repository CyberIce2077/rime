# Rime

A coding CLI that never runs out of context.

The harness owns memory; the model is stateless. Every call is assembled fresh from a small system prompt, a state file (goal, plan, decisions, done/todo), the last few turns, and later, snippets retrieved from the full history. Tool output is capped before the model sees it. The full history stays on disk and is never sent back whole.

## Status

Claude (Opus 5.5) through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), signed in with your own Claude login, for personal use. Before a public release Rime will switch to API-key login, as the Agent SDK terms require for third-party tools. Each message is one call: a short fixed system prompt, then the project memory, the task state, one-line summaries of the turns before, relevant turns from past sessions, the last turns and your message. The last turn keeps its tool calls (output cut to 5 + 5 lines); the three before it list theirs on one line with handles Claude can `open`. Claude Code's own tools, settings, MCP servers and claude.ai connectors are off; the model uses Rime's tools: `read`, `grep` (find lines in a file or folder, so a big file isn't read whole every turn), `write` and `edit` (inside the project folder; one edit call can make several changes, all or none), `bash` (you approve each command in a `提訴 REQUEST` prompt: ←/→ and Enter, Esc denies), `recall` (search every past session), `open` (a past turn or a cut tool output in full), `update_state` and `update_memory`. Rime reminds Claude when the task state goes stale or the project memory is empty. Long output is cut to its start and end before the model sees it; the full output is kept. Esc stops a reply. You can keep typing while Claude works: Enter queues the message and Rime hands it to Claude right after its next tool finishes, so it lands in the same turn (shown where it landed); ↑ takes the last waiting message back to edit. The lines under each reply show the tokens Claude used and what the next call will send against the full history (token counts follow Claude's real numbers), and come back when you resume.

Full screen like Claude Code: the conversation on top, the input pinned to the bottom, the mouse wheel scrolls the conversation (scrolled up, the input's top rule offers `最下部 JUMP TO BOTTOM (CLICK) ↓` and counts new lines arriving below). `/` opens the command menu above the input (↑/↓ to pick, Tab to complete, Enter to run, Esc to clear). The only command is `/exit`. Drag to select text (double-click for a word, triple-click for a line, drag past the top or bottom to scroll); letting go copies it to the clipboard. While Claude works, each step shows in the conversation: the live one with a spinner and Claude's current thinking (`◢ 第参段 思考中 THINKING`), finished ones as short rows with how long they took (`✓ 第弐段 解析 READ src/config.ts  0.1 s`). In the input, Ctrl+V pastes the clipboard, images included (`CLIPBOARD:IMAGE  CTRL+V:PASTE` shows when there is an image), ↑/↓ step through earlier messages, Shift+Enter (or Option+Enter, or `\` then Enter) starts a new line, a long paste shows as `[Pasted text #1 +70 lines]` (the full text is sent), Alt+Backspace deletes a word, Alt+←/→ moves by word, and Backspace deletes selected text. Exiting brings the terminal back exactly as it was.

Orange on black, with EVA-02 red for what's live. Claude's markdown is styled: bold, `code` on a grey chip, headings as panel titles, code blocks behind a gutter. The line under the input starts with Rime's state (`待機` standby, `審議中` and a running timer while responding); right-aligned above the input, `SYNC` shows how much of the history the next call doesn't have to resend. Errors carry a `警告` (warning) badge. Each session is an episode of its folder: resuming one opens with its title card (`第参話` = the folder's third session), and the picker lists sessions by episode.

A project is the folder you start `rime` in, like Claude Code. Everything goes into one SQLite database, `~/.rime/rime.db`: the conversations (saved after each reply, full-text search across sessions and projects), the project memory (decisions and facts every session in the folder sees) and each session's task state (goal, plan, done, todo), with every update kept as history. Nothing lands in the project's repo. On exit Rime prints how to resume.

Search is hybrid: keywords (SQLite FTS5, good at exact tokens like error codes and paths) and meaning (a small local embedding model, good at other wordings), merged by rank. Each turn is embedded right after it's saved, and older turns are filled in while Rime is open. The model runs in a child process that exits after a minute idle and always with Rime, so Rime itself stays small. The vectors live in the same database ([sqlite-vec](https://github.com/asg017/sqlite-vec)). Before each message, Rime looks for relevant turns in this folder's past sessions (step `第零段 検索 HISTORY`) and adds at most 3; a small local reranker, [Qwen3-Reranker-0.6B](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B) (639MB, Apache-2.0), keeps only the ones that answer it. After each turn a small local model, [MiniCPM5-2B](https://huggingface.co/openbmb/MiniCPM5-2B) (1.6GB, Apache-2.0), writes a one-line summary, so older turns cost about 40 tokens each. Each model runs in its own child process that exits when idle. On first run (or if one is missing) Rime downloads the models, [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) (37MB, MIT) first, to `~/.rime/models/` in the background, pinned and checked by SHA-256; until then, or when offline, search is keywords only and there are no summaries.

```sh
npm install
npm link              # puts `rime` on your PATH
rime                  # new session
rime --resume [id]    # resume a session (the short id from the header works); no id opens a picker like Claude Code's
```

Needs Node 24+ (runs TypeScript directly) and a signed-in Claude Code (`claude` login with a Pro/Max plan).

`npm test` runs the tests, `npm run check` type-checks.

## Next

- API-key login (needed before a public release)
- Old tool output stubbed step by step within a long turn (for browser screenshots)
- A local model (llama.cpp) as the fallback when the usage limit is hit
