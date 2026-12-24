/**
 * Test-only Portfolio Controller fixture.
 *
 * Run authorization belongs to the controller Session. The orchestrator
 * conformance tests still want to delegate one `(workspace, feature)` without
 * going through the panel's human command flow, so this helper creates a
 * normal Session, marks it as the recorded controller identity and grants the
 * durable all-Workspaces run authority the delegate action requires. The
 * production controller whitelist and the controller-only authorization checks
 * still run on every call.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const libUrl = name => pathToFileURL(join(process.cwd(), 'lib', name)).href

/** Create one test Portfolio Controller Session in this Host. */
export async function createTestController(ctx, host, provider = 'harness-fake') {
  const { PortfolioControllerStore, portfolioControllerScopes } = await import(libUrl('portfolio-controller.js'))
  const sessionId = `test-controller-${randomUUID().slice(0, 8)}`
  const base = await mkdtemp(join(host.home ?? process.env.DSH_HOME ?? '/tmp', 'controller-'))
  const now = new Date().toISOString()
  // Record the durable controller identity and the in-memory scope BEFORE
  // creating the Agent. The agent/created listeners refresh the scope from
  // the durable record; creating first opened a window where a late refresh
  // read the previous controller and overwrote this test's session id
  // (flaky not-main-session on superagent_portfolio delegate).
  await new PortfolioControllerStore().run(async (state) => {
    state.controller = {
      sessionId,
      name: 'portfolio-controller',
      createdAt: now,
      updatedAt: now,
      promptedAt: now,
    }
  })
  portfolioControllerScopes.set(sessionId)
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: base },
    agentOptions: { provider, model: 'fake-model' },
  })
  return { agent: handle.agent, handle, sessionId }
}

/** Grant the durable all-Workspaces run authority record. */
export async function grantTestRunAuthority() {
  const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await import(
    libUrl('portfolio-run-authority.js')
  )
  await new PortfolioRunAuthorityStore().run(async (state) => {
    grantPortfolioRunAuthority(state, { scope: { kind: 'all' }, grantedBy: 'human:test' })
  })
}

/**
 * Create a controller and grant it the all-Workspaces run authority.
 * @returns the controller Agent to call `superagent_portfolio` from.
 */
export async function ensureTestController(ctx, host, provider = 'harness-fake') {
  const { agent } = await createTestController(ctx, host, provider)
  await grantTestRunAuthority()
  return agent
}

/** Write the spec a controller delegation requires for one feature. */
export async function writeTestSpec(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
}
