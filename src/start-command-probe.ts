/**
 * Best-effort, read-only probing of start-command candidates from repository
 * files. A missing or malformed file only removes a candidate; the human
 * always confirms a candidate or enters their own command.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DOCS_DIR } from './workspace-layout.js'

/** Most start-command candidates offered at once. */
export const MAX_START_CANDIDATES = 4

/** Script names that plausibly start a development server, in preference order. */
const START_SCRIPTS = ['dev', 'start', 'serve', 'develop']

/** Make targets that plausibly start a service, in preference order. */
const START_TARGETS = ['run', 'dev', 'start', 'serve']

/** Compose file names, in the order Docker itself prefers them. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

async function isFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch {
    return false
  }
}

async function packageScripts(directory: string): Promise<string[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  } catch {
    return []
  }
  if (parsed === null || typeof parsed !== 'object') return []
  const scripts = (parsed as { scripts?: unknown }).scripts
  if (scripts === null || typeof scripts !== 'object') return []
  const names = Object.keys(scripts as Record<string, unknown>)
  return START_SCRIPTS.filter(name => names.includes(name))
}

async function makeTargets(directory: string): Promise<string[]> {
  let content: string
  try {
    content = await readFile(join(directory, 'Makefile'), 'utf8')
  } catch {
    return []
  }
  const declared = new Set<string>()
  for (const line of content.split('\n')) {
    const match = /^([A-Za-z0-9_.-]+)\s*:/u.exec(line)
    if (match !== null) declared.add(match[1] as string)
  }
  return START_TARGETS.filter(name => declared.has(name))
}

async function hasComposeFile(directory: string): Promise<boolean> {
  for (const name of COMPOSE_FILES) {
    if (await isFile(join(directory, name))) return true
  }
  return false
}

/**
 * Probe top-level repository directories for plausible start commands.
 * @param root - Workspace root.
 * @returns unique candidate commands, at most {@link MAX_START_CANDIDATES}.
 */
export async function detectStartCommands(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const repos = entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && entry.name !== DOCS_DIR
      && entry.name !== 'refs')
    .map(entry => entry.name)
    .sort()
  const candidates: string[] = []
  for (const repo of repos) {
    if (candidates.length >= MAX_START_CANDIDATES) break
    const directory = join(root, repo)
    const prefix = `cd ${repo} && `
    for (const script of await packageScripts(directory)) {
      candidates.push(`${prefix}pnpm run ${script}`)
      if (candidates.length >= MAX_START_CANDIDATES) break
    }
    if (candidates.length >= MAX_START_CANDIDATES) break
    for (const target of await makeTargets(directory)) {
      candidates.push(`${prefix}make ${target}`)
      if (candidates.length >= MAX_START_CANDIDATES) break
    }
    if (candidates.length >= MAX_START_CANDIDATES) break
    if (await hasComposeFile(directory)) candidates.push(`${prefix}docker compose up`)
  }
  return [...new Set(candidates)].slice(0, MAX_START_CANDIDATES)
}
