import { readFileSync } from 'node:fs'
import { stripSkillFrontmatter } from '../src/skills.js'

const root = new URL('../../', import.meta.url)

/** Read one repository file as UTF-8 text. */
export function readAsset(path: string): string {
  return readFileSync(new URL(path, root), 'utf8')
}

/**
 * Read one skill asset without its leading YAML frontmatter block.
 * Tests use this when they assert on the asset body rather than the metadata.
 */
export function readSkillBody(path: string): string {
  return stripSkillFrontmatter(readAsset(path))
}
