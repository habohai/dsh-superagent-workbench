import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  portfolioShortId,
  portfolioShortIdWorkspaceTitle,
} from '../src/portfolio-short-id.js'
import type { PortfolioShortIdWorkspace } from '../src/portfolio-short-id.js'
import { describePortfolioRunAuthorityScope } from '../src/portfolio-run-authority.js'

const UNIQUE: PortfolioShortIdWorkspace[] = [
  { root: '/Users/habo.hai/zdtc/code/ai-platform/feat-superagent-v2', title: 'feat-superagent-v2' },
  { root: '/Users/habo.hai/zdtc/code/ai-platform/other', title: 'other' },
]

test('the shared short id is {workspaceTitle}.{feature}, never the Workspace root', () => {
  assert.equal(
    portfolioShortId({ workspace: UNIQUE[0]!.root, feature: 'agent-robustness' }, UNIQUE),
    'feat-superagent-v2.agent-robustness',
  )
  assert.equal(
    portfolioShortId({ workspace: UNIQUE[0]!.root, feature: 'environment-panel' }, UNIQUE),
    'feat-superagent-v2.environment-panel',
  )
  assert.equal(portfolioShortIdWorkspaceTitle(UNIQUE[0]!.root, UNIQUE), 'feat-superagent-v2')
})

test('a missing or empty Workspace title falls back to the root in the same shape', () => {
  const noTitles: PortfolioShortIdWorkspace[] = [
    { root: '/w/one' },
    { root: '/w/one', title: '' },
  ]
  assert.equal(portfolioShortId({ workspace: '/w/one', feature: 'alpha' }, noTitles), '/w/one.alpha')
  assert.equal(portfolioShortIdWorkspaceTitle('/w/one', noTitles), undefined)

  const unknownRoot = [{ root: '/w/other', title: 'Other' }]
  assert.equal(
    portfolioShortId({ workspace: '/w/one', feature: 'alpha' }, unknownRoot),
    '/w/one.alpha',
    'a root the caller has not read also falls back to itself, never to a guessed title',
  )
})

test('duplicate Workspace titles fall back to each root instead of collapsing two Workspaces', () => {
  const duplicated: PortfolioShortIdWorkspace[] = [
    { root: '/w/one', title: 'Same' },
    { root: '/w/two', title: 'Same' },
    { root: '/w/three', title: 'Three' },
  ]
  assert.equal(portfolioShortId({ workspace: '/w/one', feature: 'alpha' }, duplicated), '/w/one.alpha')
  assert.equal(portfolioShortId({ workspace: '/w/two', feature: 'alpha' }, duplicated), '/w/two.alpha')
  assert.equal(portfolioShortIdWorkspaceTitle('/w/one', duplicated), undefined)
  assert.equal(portfolioShortIdWorkspaceTitle('/w/two', duplicated), undefined)
  // A title that is unique still wins even while another Workspace shares a
  // different title with nothing else.
  assert.equal(portfolioShortId({ workspace: '/w/three', feature: 'alpha' }, duplicated), 'Three.alpha')

  // Whitespace does not make a missing title look unique.
  const blank: PortfolioShortIdWorkspace[] = [
    { root: '/w/one', title: '   ' },
    { root: '/w/two', title: '' },
  ]
  assert.equal(portfolioShortId({ workspace: '/w/one', feature: 'alpha' }, blank), '/w/one.alpha')
})

test('the authority scope description reuses the same short id and fallback', () => {
  const scope = {
    kind: 'selected' as const,
    items: [
      { workspace: UNIQUE[0]!.root, feature: 'agent-robustness' },
      { workspace: UNIQUE[0]!.root, feature: 'environment-panel' },
    ],
  }
  assert.equal(
    describePortfolioRunAuthorityScope(scope, UNIQUE),
    'feat-superagent-v2.agent-robustness, feat-superagent-v2.environment-panel',
  )
  const duplicated: PortfolioShortIdWorkspace[] = [
    { root: '/w/one', title: 'Same' },
    { root: '/w/two', title: 'Same' },
  ]
  assert.equal(
    describePortfolioRunAuthorityScope({
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'alpha' }, { workspace: '/w/two', feature: 'alpha' }],
    }, duplicated),
    '/w/one.alpha, /w/two.alpha',
  )
  assert.equal(
    describePortfolioRunAuthorityScope(scope),
    `${UNIQUE[0]!.root} agent-robustness, ${UNIQUE[0]!.root} environment-panel`,
    'a caller without a title listing still gets the exact root / feature pair',
  )
})

test('every console pair display imports the shared formatter instead of concatenating a pair', () => {
  const panel = readFileSync(
    fileURLToPath(new URL('../../src/client/panel.tsx', import.meta.url)),
    'utf8',
  )
  assert.match(panel, /import \{[^}]*portfolioShortId[^}]*\} from '\.\.\/portfolio-short-id\.js'/u)
  assert.match(panel, /portfolioShortId\(item, authorityOptions\)/u)
  assert.match(panel, /portfolioShortId\(row, authorityOptions\)/u)
  assert.doesNotMatch(panel, /\{row\.workspaceTitle \?\? row\.workspace\} · \{row\.feature\}/u)
  assert.doesNotMatch(panel, /authority\.scopePair', \{ workspace: item\.workspace, feature: item\.feature \}/u)

  const commandView = readFileSync(
    fileURLToPath(new URL('../../src/client/command-view.tsx', import.meta.url)),
    'utf8',
  )
  assert.match(commandView, /import \{ portfolioShortId \} from '\.\.\/portfolio-short-id\.js'/u)
  assert.match(
    commandView,
    /portfolioShortId\(\{ workspace: item\.workspace, feature: item\.feature \}, workspaces\)/u,
  )
})
