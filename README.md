# Rime

A coding CLI that never runs out of context.

The harness owns memory; the model is stateless. Every call is assembled fresh from a small system prompt, a state file (goal, plan, decisions, done/todo), the last few turns, and later, snippets retrieved from the full history. Tool output is capped before the model sees it. The full history stays on disk and is never sent back whole.

## Status

Claude through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), signed in with your own Claude login. Claude is only the model backend: Rime owns the context, the tools, the MCP servers and the skills, so other providers can follow. Each message is one call: a short fixed system prompt, then the project memory, the task state, one-line summaries of the turns before, relevant turns from past sessions (marked as background), the last turns and your message. The last turn keeps its tool calls (output cut to 5 + 5 lines); the three before it list theirs on one line with handles the model can `open`. Claude Code's own tools, settings, MCP servers and claude.ai connectors are off; the model uses Rime's tools: `read`, `grep`, `write` and `edit` (inside the project folder; one edit call can make several changes, all or none), `bash`, `ask` (questions for you, below), `recall` (search every past session), `open` (a past turn or a cut tool output in full), `update_state`, `update_memory`, `skill`, `job` (a background command, below), and three that hand work to helper models: `explore` (reads and greps the code and answers), `ops` (email, chat, issues, the browser — through your MCP servers) and `delegate` (either of those in the background, below). Long output is cut to its start and end before the model sees it; the full output is kept. Esc stops a reply; every turn is saved, a stopped or failed one too. You can keep typing while the model works: Enter queues the message and Rime hands it over right after the next tool finishes.

**The main model and its helpers.** `/model` picks the model and effort for each job: MAIN (Opus 5.5 at medium effort by default, like Claude Code, or Sonnet) does the work; helper models (Haiku by default) explore the code, do the side work (`ops`), write the one-line turn summaries and pick the relevant past turns. A helper works in its own small context with only the tools its job needs and hands back a short answer, so a 30k-token inbox or web page never reaches the main model; its full output stays one `open` away. Under each reply: `MAIN:12.1k  HELPERS:29.8k  CACHED:56%  TIME:17s` (tokens of the main model and of the helpers, the share read from the prompt cache, the turn's time); every model's tokens are saved per turn.

**Long work.** Rime never compacts. Near a turn's limits (step 90 of 100, or 75% of the context window) the model saves its progress to the task state and Rime goes on in a fresh turn by itself, up to 5 in a row; a loop check stops a turn that runs the same tool with the same result 3 times. Both are switches in `/settings`. A shell command stops after 2 minutes (the model can ask for up to 10) and a time-out or Esc stops everything it started. Anything longer, or that never ends on its own (a build, a deploy, waiting on CI, a watcher, a server), runs as a background job: it keeps going across turns, `監視 JOBS:1 RUNNING ↓` shows on the line under the input, ↓ on an empty input opens the jobs panel (live output, X stops one), the chat gets a line for every change (`監視 JOB 1:STARTED`, `ENDED`, `FAILED`, …), and when a job ends Rime tells the model, starting a turn if it's idle. Exiting with jobs running asks whether to stop them, leave them running (the next Rime in that folder picks them up again) or stay. Side work that takes a while (research across the code, going through issues or a mailbox) can go to a background helper the same way: up to 3 run at once, more wait their turn, they show in the same panel (live steps and tokens, X stops one) with `監視 HELPER 1:STARTED` / `ENDED` lines, and the helper's answer comes back to the model as a new message. Helpers never edit code.

**Asking you.** One design for everything that stops and asks: `═══ 提訴 REQUEST · MAIN (↑↓ · ENTER · ESC · TYPE TO SAY WHY) ═══` before a shell command or a helper's write (`承認 APPROVE`, `常時 ALWAYS APPROVE` — remembered for this project —, `否決 DENY`; typing says what to do instead), and `質問 QUESTION` for choices that are yours (1–4 questions, options with previews, checkboxes, notes, `自答 YOUR OWN ANSWER…`, `協議 LET'S TALK FIRST`). An MCP server's questions use the same box. A request too long for the box is printed in full in the conversation above it. Every outcome stays in the transcript as a badge (`決議 承認`, `回答 回答`, …).

**Permissions.** `/permissions` picks how Rime asks: `標準 NORMAL` (reads run freely, the rest asks), or `全承認 BYPASS` for this session (not saved), this project or everywhere (both saved). In bypass every request is approved without asking and leaves a `決議 全承認 auto-approved` line; skills' denied tools stay blocked and questions that are yours still ask. While it's on, `╱╱╱╱ 全承認 BYPASS · THIS PROJECT` sits at the right of the line under the input.

**MCP.** Rime connects to MCP servers itself: `~/.rime/mcp.json` (and `.rime/mcp.json` in a project; imported once from Claude Code's config on first run), stdio, http and sse, with its own OAuth sign-in for remote servers (the browser opens once; tokens stay in `~/.rime/mcp-auth.json`). `/mcp` lists the servers by source with their status and tools (READ runs freely, ASK needs your approval), signs in, turns them on or off, and saves a browser token. `+ ADD SERVER` adds one from what its instructions give you (a command, a URL, a `claude mcp add …` line or JSON): Rime suggests a name, asks whether it's for all projects or this one, then saves, connects and signs in. For a browser the helpers can use, add [Playwright MCP](https://github.com/microsoft/playwright-mcp) in extension mode; Rime keeps its page snapshots out of your project.

**Skills.** `SKILL.md` files, like Claude Code's, with Rime's fields: `agents` (main, ops, explore), `always` (in every call, or loaded when it fits), `denied-tools` (blocked in code) and `allowed-tools` (no approval). The built-in job descriptions are skills too (`skills/`); yours go in `~/.rime/skills` or a project's `.rime/skills`. `/skills` lists them with what they cost per call and turns them on or off.

Full screen like Claude Code: the conversation on top, the input pinned to the bottom, the mouse wheel scrolls the conversation. `/` opens the command menu: `/model`, `/skills`, `/mcp`, `/permissions`, `/settings`, `/exit`. Drag to select text (double-click for a word, triple-click for a line); letting go copies it. While the model works, each step shows in the conversation: the live one with a spinner and its current thinking, finished ones as short rows with how long they took (`✓ 第弐段 解析 READ src/config.ts  0.1 s`, `✓ 第参段 作戦 OPS browser: …`). In the input, Ctrl+V pastes the clipboard, images included, ↑/↓ step through earlier messages, Shift+Enter starts a new line, a long paste shows as `[Pasted text #1 +70 lines]`. Exiting brings the terminal back exactly as it was.

Orange on black, with EVA-02 red for what's live. The line under the input starts with Rime's state (`待機` standby, `審議中` and a running timer while responding); right-aligned above the input, `SYNC` shows how much of the history the next call doesn't have to resend. Errors carry a `警告` (warning) badge. Each session is an episode of its folder: resuming one opens with its title card (`第参話` = the folder's third session), and the picker lists sessions by episode.

A project is the folder you start `rime` in, like Claude Code. Everything goes into one SQLite database, `~/.rime/rime.db`: the conversations (everything the chat showed, commands included, so a resumed session looks exactly as it did), the project memory and each session's task state, with every update kept as history. Nothing lands in the project's repo. On exit Rime prints how to resume.

Search is hybrid: keywords (SQLite FTS5) and meaning (a small local embedding model, [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5), 37MB, MIT, downloaded on first run to `~/.rime/models/`, pinned and checked by SHA-256), merged by rank; the vectors live in the same database ([sqlite-vec](https://github.com/asg017/sqlite-vec)). Before each message Rime looks for relevant turns in this folder's past sessions (step `第零段 検索 HISTORY`), and a helper model keeps only the ones that help, at most 3.

```sh
npm install
npm link              # puts `rime` on your PATH
rime                  # new session
rime --resume [id]    # resume a session (the short id from the header works); no id opens a picker like Claude Code's
```

Needs Node 24+ (runs TypeScript directly) and a signed-in Claude Code (`claude` login with a Pro/Max plan).

`npm test` runs the tests, `npm run check` type-checks.

## Next

- `/stats`: tokens per turn, per model and job, over a session
- Another model provider next to Claude
- A real long task (days, 100+ messages) measured end to end
