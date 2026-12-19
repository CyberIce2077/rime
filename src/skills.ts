// Ryosanki skills: each agent's job description and rules, as SKILL.md files (Claude Code's format plus Ryosanki's fields).
// Built-in ones ship in skills/ (the main model's, the ops helper's and the explorer's prompts); the user's in
// ~/.ryosanki/skills/<name>/SKILL.md and <project>/.ryosanki/skills/<name>/SKILL.md replace a built-in of the same name, the
// project's winning. Frontmatter:
//   name, description
//   agents: main, ops, explore     (who reads it; default main; 'senior', the old name, still means main)
//   always: true                   (its text is in every call of those agents; false: listed by description, loaded
//                                   with the skill tool when it fits)
//   denied-tools: a, b_*           (Ryosanki blocks these tools, whatever the model wants)
//   allowed-tools: c, bash(git *)  (Ryosanki runs these without the 提訴 approval)
// Provider-independent: nothing here knows about Anthropic.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOME, PROJECT_DIR } from './home.ts'

export type Agent = 'main' | 'ops' | 'explore'
export type Skill = { name: string; description: string; agents: Agent[]; always: boolean; denied: string[]; allowed: string[]; body: string; path: string }

const BUILT_IN = fileURLToPath(new URL('../skills/', import.meta.url))

// Frontmatter (between --- lines, key: value; lists as "a, b" or "[a, b]") and the body after it.
export function parseSkill(text: string, path: string): Skill | undefined {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return
  // key: value, or key: (or > / |) followed by indented lines: "- item" lines become a list, others one text.
  const meta: Record<string, string> = {}
  let key = ''
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/)
    if (kv) (key = kv[1].toLowerCase()), (meta[key] = /^[>|][-+]?$/.test(kv[2].trim()) ? '' : kv[2].trim())
    else if (key && /^\s+\S/.test(line)) {
      const item = line.trim().match(/^-\s+(.*)$/)
      meta[key] = [meta[key], item ? item[1] : line.trim()].filter(Boolean).join(item ? ', ' : ' ')
    }
  }
  for (const k in meta) meta[k] = meta[k].replace(/^["']|["']$/g, '')
  if (!meta.name) return
  const list = (v = '') => v.replace(/^\[|\]$/g, '').split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  const agents = list(meta.agents).map(a => a.toLowerCase().replace(/^senior$/, 'main')).filter((a): a is Agent => a === 'main' || a === 'ops' || a === 'explore')
  return {
    name: meta.name, description: meta.description ?? '', agents: agents.length ? agents : ['main'], always: meta.always === 'true',
    denied: list(meta['denied-tools']), allowed: list(meta['allowed-tools']), body: m[2].trim(), path,
  }
}

const readDir = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap(d => {
        const path = join(dir, d.name, 'SKILL.md')
        const s = d.isDirectory() && existsSync(path) ? parseSkill(readFileSync(path, 'utf8'), path) : undefined
        return s ? [s] : []
      })
    : []

// The agents' job descriptions: always on (/skills shows them locked); a skill of the user's with the name replaces one.
export const LOCKED = ['main', 'ops', 'explore']
const USER = join(HOME, 'skills')
export const sourceOf = (s: Skill) => (s.path.startsWith(BUILT_IN) ? 'BUILT-IN' : s.path.startsWith(USER) ? 'USER' : 'PROJECT')

// Read on every call (a few small files), so an edited skill counts from the next message. off: names turned off in
// /skills (the locked ones stay on).
export function loadSkills(cwd: string, off: string[] = [], dirs = [BUILT_IN, USER, join(cwd, PROJECT_DIR, 'skills')]) {
  const byName = new Map<string, Skill>()
  for (const dir of dirs) for (const s of readDir(dir)) byName.set(s.name, s)
  return [...byName.values()].filter(s => LOCKED.includes(s.name) || !off.includes(s.name))
}

// A pattern is a tool name with * wildcards, or name(argument) for a tool's main argument (bash(git status*);
// Claude Code's bash(git status:*) means the same).
const glob = (p: string) => new RegExp(`^${p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'is')
export function matches(patterns: string[], tool: string, arg = '') {
  return patterns.some(p => {
    const m = p.match(/^([^(]+)\((.*)\)$/)
    return m ? glob(m[1].trim()).test(tool) && glob(m[2].trim().replace(/:\*$/, '*')).test(arg) : glob(p).test(tool)
  })
}

// A shell command chains others with these (; && || | ` $( > < newline): an allow rule never covers such a command (it
// goes to the user's approval), and a deny rule checks each part. ponytail: deny is best effort (sh -c, eval, an
// alias still get past it); approval is the real guard.
const CHAIN = /[;&|`$()<>\r\n]/
const parts = (cmd: string) => cmd.split(/[;&|`\r\n]+|\$\(|[()]/).map(p => p.trim().replace(/^(command|exec|sudo|env)\s+/, '').replace(/^\S*\//, '')).filter(Boolean)

// What one agent gets: the text of its always-skills (built-in role first), a listing of its on-demand skills, their
// bodies by name, and the tool rules of all of them (denied wins over allowed).
export function forAgent(skills: Skill[], agent: Agent) {
  const mine = skills.filter(s => s.agents.includes(agent))
  const always = mine.filter(s => s.always).sort((a, b) => Number(!a.path.startsWith(BUILT_IN)) - Number(!b.path.startsWith(BUILT_IN)))
  const onDemand = mine.filter(s => !s.always)
  const listing = onDemand.length ? `Skills (load one with the skill tool when it fits the task):\n${onDemand.map(s => `- ${s.name}: ${s.description}`).join('\n')}` : ''
  const denied = mine.flatMap(s => s.denied)
  const allowed = mine.flatMap(s => s.allowed)
  const isDenied = (tool: string, arg?: string) => (arg ? [arg, ...parts(arg)] : ['']).some(a => matches(denied, tool, a))
  // Told up front, so the agent plans around them (otherwise a helper asked the user to confirm a blocked delete).
  const blocked = denied.length ? `Ryosanki blocks these tools for you, whatever you try: ${denied.join(', ')}. Don't plan around them or look for another way; say it's not allowed.` : ''
  return {
    system: [...always.map(s => s.body), blocked, listing].filter(Boolean).join('\n\n'),
    onDemand: Object.fromEntries(onDemand.map(s => [s.name, s.body])) as Record<string, string>,
    denied: isDenied,
    allowed: (tool: string, arg?: string) => !isDenied(tool, arg) && !(arg && CHAIN.test(arg)) && matches(allowed, tool, arg),
  }
}

// 常時 always approve (2026-12-14): what it allows for a shell command. The command's program, and for tools whose
// first word is a family (git, npm…) its subcommand too: `git status --short` → bash(git status*), `ls -la` → bash(ls*).
// A chained command (; && | $( > …) gets none: allow rules never cover those.
const FAMILIES = new Set('git npm npx pnpm yarn bun deno node python python3 pip uv cargo go docker kubectl gh brew make rails bundle bin/rails swift xcodebuild'.split(' '))
export function bashPattern(command: string) {
  if (CHAIN.test(command)) return
  const [first, second] = command.trim().split(/\s+/)
  if (!first) return
  return `bash(${FAMILIES.has(first) && second && !second.startsWith('-') ? `${first} ${second}` : first}*)`
}

// The project's 常時 approvals as a skill (rows in ryosanki.db, not a file), so they show in /skills and can be turned off
// there like any skill.
export const APPROVED = 'approved'
export const approvedSkill = (patterns: string[]): Skill => ({
  name: APPROVED, description: 'What you allowed with 常時 always approve in this project', agents: ['main', 'ops'], always: true, denied: [], allowed: patterns, body: '', path: 'ryosanki.db',
})
