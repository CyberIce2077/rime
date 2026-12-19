import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvedSkill, bashPattern, forAgent, loadSkills, matches, parseSkill } from './skills.ts'

const skill = (dir: string, name: string, text: string) => (mkdirSync(join(dir, name), { recursive: true }), writeFileSync(join(dir, name, 'SKILL.md'), text))

test('parseSkill reads the frontmatter and the body', () => {
  const s = parseSkill('---\nname: mail\ndescription: "How: email"\nagents: [ops, senior]\nalways: true\ndenied-tools: outlook_send_mail, teams_send_*\n---\nNever send.\n', 'x')!
  assert.deepEqual([s.name, s.description, s.agents, s.always, s.denied, s.allowed, s.body], ['mail', 'How: email', ['ops', 'main'], true, ['outlook_send_mail', 'teams_send_*'], [], 'Never send.'])
  assert.equal(parseSkill('no frontmatter', 'x'), undefined)
  assert.deepEqual(parseSkill('---\nname: a\n---\nb', 'x')!.agents, ['main']) // default agent, on demand
  assert.deepEqual(parseSkill('---\nname: a\nagents: senior, ops\n---\nb', 'x')!.agents, ['main', 'ops']) // the old name still works
})

test('matches: wildcards and name(argument) patterns', () => {
  assert.ok(matches(['teams_send_*'], 'teams_send_chat_message'))
  assert.ok(!matches(['teams_send_*'], 'teams_list_chats'))
  assert.ok(matches(['bash(git status*)'], 'bash', 'git status --short'))
  assert.ok(!matches(['bash(git status*)'], 'bash', 'git push'))
  assert.ok(!matches(['bash(git *)'], 'bash', 'rm -rf / ; git log')) // the whole command must match
})

test('forAgent: role first, project replaces built-in by name, denied beats allowed, on-demand listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ryosanki-skills-'))
  const [builtIn, project] = [join(root, 'b'), join(root, 'p')]
  skill(builtIn, 'ops', '---\nname: ops\nagents: ops\nalways: true\n---\nYou are a junior.')
  skill(builtIn, 'main', '---\nname: main\nalways: true\n---\nYou are the main model.')
  skill(project, 'mail', '---\nname: mail\nagents: ops\nalways: true\nallowed-tools: outlook_*\ndenied-tools: outlook_send_mail\n---\nDrafts only.')
  skill(project, 'teams', '---\nname: teams\ndescription: Teams lookups\nagents: ops\n---\nList chats first.')
  skill(project, 'main', '---\nname: main\nalways: true\n---\nYou are my main model.')
  const skills = loadSkills('', [], [builtIn, project])
  const ops = forAgent(skills, 'ops')
  assert.equal(ops.system, 'You are a junior.\n\nDrafts only.\n\nRyosanki blocks these tools for you, whatever you try: outlook_send_mail. Don\'t plan around them or look for another way; say it\'s not allowed.\n\nSkills (load one with the skill tool when it fits the task):\n- teams: Teams lookups')
  assert.deepEqual(ops.onDemand, { teams: 'List chats first.' })
  assert.ok(ops.allowed('outlook_create_draft'))
  assert.ok(!ops.allowed('outlook_send_mail') && ops.denied('outlook_send_mail'))
  assert.equal(forAgent(skills, 'main').system, 'You are my main model.')
  assert.equal(forAgent(skills, 'explore').system, '')
})

test('bash rules: allow never covers chained commands, deny checks every part', () => {
  const root = mkdtempSync(join(tmpdir(), 'ryosanki-skills-'))
  skill(root, 'sh', '---\nname: sh\nalways: true\nallowed-tools: bash(echo *), Bash(git status:*)\ndenied-tools: bash(rm *)\n---\nx')
  const r = forAgent(loadSkills('', [], [root]), 'main')
  assert.ok(r.allowed('bash', 'echo hi') && r.allowed('bash', 'git status -s'))
  for (const c of ['echo hi; rm x.txt', 'echo hi && rm -rf x', 'echo $(rm x.txt)', 'echo hi\nrm x', 'echo a | sh', 'echo a > f'])
    assert.ok(!r.allowed('bash', c), c) // to approval
  for (const c of ['rm x', ' rm x', '/bin/rm x', 'command rm x', 'ls; rm x', 'echo $(rm x)'])
    assert.ok(r.denied('bash', c), c)
  assert.ok(!r.denied('bash', 'ls dir/'))
  assert.match(r.system, /Ryosanki blocks these tools for you, whatever you try: bash\(rm \*\)/)
})

test('parseSkill: YAML block lists, folded text, agent names in any case', () => {
  const s = parseSkill('---\nname: x\ndescription: >\n  Two\n  lines\nagents: Ops\ndenied-tools:\n  - delete_contact\n  - send_*\n---\nb', 'p')!
  assert.deepEqual([s.description, s.agents, s.denied], ['Two lines', ['ops'], ['delete_contact', 'send_*']])
})

test('loadSkills leaves out skills turned off, never the locked job descriptions', () => {
  const root = mkdtempSync(join(tmpdir(), 'ryosanki-skills-'))
  skill(root, 'ops', '---\nname: ops\nagents: ops\nalways: true\n---\nJunior.')
  skill(root, 'release', '---\nname: release\ndescription: r\n---\nSteps.')
  assert.deepEqual(loadSkills('', ['release', 'ops'], [root]).map(s => s.name), ['ops'])
})

test('bashPattern: the program, a family tool with its subcommand; none for a chained command', () => {
  assert.equal(bashPattern('git status --short'), 'bash(git status*)')
  assert.equal(bashPattern('npm test'), 'bash(npm test*)')
  assert.equal(bashPattern('git --version'), 'bash(git*)')
  assert.equal(bashPattern('ls -la src'), 'bash(ls*)')
  assert.equal(bashPattern('git status; rm -rf x'), undefined)
  assert.equal(bashPattern('echo $(whoami)'), undefined)
})

test('approvedSkill: the project approvals allow for the main model and the ops helper, chained commands still ask', () => {
  const skills = [approvedSkill(['bash(git status*)', 'browser_click'])]
  assert.ok(forAgent(skills, 'main').allowed('bash', 'git status -s'))
  assert.ok(!forAgent(skills, 'main').allowed('bash', 'git status; rm x'))
  assert.ok(forAgent(skills, 'ops').allowed('browser_click'))
  assert.equal(forAgent(skills, 'main').system, '') // no text in the prompt
})
