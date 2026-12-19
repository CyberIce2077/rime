// Ryosanki's own folder: the database, MCP config and sign-ins, skills, models, jobs, the Mac helper.
// Renamed from Rime on 2026-12-19: the first start moves ~/.rime here once (a rename on the same disk, nothing copied),
// renames the database, and points the paths saved in its files at the new folder.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const HOME = join(homedir(), '.ryosanki')
export const PROJECT_DIR = '.ryosanki' // a project's own config: .ryosanki/mcp.json, .ryosanki/skills

export function moveOld(old = join(homedir(), '.rime'), home = HOME) {
  if (existsSync(home) || !existsSync(old)) return false
  renameSync(old, home)
  for (const end of ['', '-wal', '-shm']) // SQLite finds its WAL by name: all three move together
    if (existsSync(join(home, `rime.db${end}`))) renameSync(join(home, `rime.db${end}`), join(home, `ryosanki.db${end}`))
  for (const file of ['mcp.json', join('jobs', 'left.json')]) { // absolute paths saved inside (e.g. Playwright's --output-dir)
    const path = join(home, file)
    if (existsSync(path)) writeFileSync(path, readFileSync(path, 'utf8').replaceAll(`${old}/`, `${home}/`))
  }
  return true
}
