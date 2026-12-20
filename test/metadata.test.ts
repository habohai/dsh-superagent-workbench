import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../../', import.meta.url)

function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(path, root), 'utf8')) as Record<string, unknown>
}

test('package metadata, locales, icon, detail and skill assets are shippable', () => {
  const pkg = json('package.json')
  assert.equal(pkg.name, 'dsh-superagent-workbench')
  assert.deepEqual(pkg.engines, { node: '^24.22.3 || >=26.13.1', dsh: '^0.3.0-rc.2' })

  const dsh = pkg.dsh as {
    bundle?: { patch?: string }
    client?: { platform?: string; external?: string[] }
  }
  assert.equal(dsh.bundle?.patch, './cordis.patch.yml')
  assert.equal(dsh.client?.platform, 'web')
  assert.ok(dsh.client?.external?.includes('react'))

  const exports = pkg.exports as Record<string, unknown>
  assert.ok(exports['./client'])
  assert.ok(exports['./locale/*.json'])
  assert.ok(exports['./icon'])
  const files = pkg.files as string[]
  for (const entry of ['lib', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'docs', 'assets', 'README.en.md']) {
    assert.ok(files.includes(entry), `package files include ${entry}`)
  }

  for (const locale of ['en', 'zh']) {
    const meta = (json(`locale/${locale}.json`) as {
      meta?: { title?: string; description?: string; detail?: string }
    }).meta
    assert.ok(meta?.title && meta.title.length > 0, `${locale} title`)
    assert.ok(meta?.description && meta.description.length > 0, `${locale} description`)
    assert.ok(meta?.detail, `${locale} detail path`)
    const detailUrl = new URL(meta.detail, root)
    assert.ok(existsSync(detailUrl), `${locale} detail file exists`)
    const detail = readFileSync(detailUrl, 'utf8')
    assert.ok(detail.includes('Superagent'), `${locale} detail content`)
    assert.ok(detail.includes(locale === 'zh' ? 'DETAIL.en.md' : 'DETAIL.md'), `${locale} language switch`)
  }

  assert.match(readFileSync(new URL('icon.svg', root), 'utf8'), /<svg\b/)
  for (const readme of ['README.md', 'README.en.md']) {
    const text = readFileSync(new URL(readme, root), 'utf8')
    assert.ok(text.includes('dsh-superagent-workbench'), `${readme} contains the package name`)
    assert.ok(text.includes(readme === 'README.md' ? 'README.en.md' : 'README.md'), `${readme} language switch`)
  }
  assert.ok(existsSync(new URL('assets/skills/workspace-init.md', root)))
  assert.ok(existsSync(new URL('assets/skills/workspace-dispatch.md', root)))
  assert.ok(existsSync(new URL('assets/skills/workspace-grill-with-docs.md', root)))
  assert.ok(existsSync(new URL('assets/skills/workspace-to-spec.md', root)))
  assert.ok(existsSync(new URL('assets/skills/workspace-to-tickets.md', root)))
  assert.ok(existsSync(new URL('assets/skills/workspace-report-bug.md', root)))
  for (const removed of ['workspace-run.md', 'workspace-implement-spec.md', 'workspace-batch.md']) {
    assert.equal(existsSync(new URL(`assets/skills/${removed}`, root)), false, `${removed} is removed`)
  }
})
