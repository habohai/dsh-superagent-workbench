/**
 * Boot a real DSH Host from DSH_INSTALL_DIR for contract tests.
 *
 * This uses the installation's own profile boot, base bundle, plugin loader,
 * tools, skills, agents, subagents, token meter and workspace registry. It
 * deliberately does not construct a fake Host or fake service interfaces.
 */

import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * A DSH_HOME owned by the whole test process. Host work is fire-and-forget
 * (for example the orchestrator terminal observer that records a model
 * error), so plugin data writes can still arrive after `close()`. Restoring
 * the ambient `DSH_HOME` — usually the developer's `~/.dsh` — at that point
 * lets such a late write land in the real plugin data files. Closing the
 * outermost Host therefore parks the process on this temporary directory.
 */
const ambientDshHome = process.env.DSH_HOME
let processIsolatedHome

async function processIsolatedDshHome(workspace) {
  if (processIsolatedHome === undefined) {
    processIsolatedHome = await mkdtemp(join(workspace, '.host-test-dsh-home-'))
    process.once('exit', () => {
      try {
        rmSync(processIsolatedHome, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup of a gitignored test directory.
      }
    })
  }
  return processIsolatedHome
}

/**
 * The Web/desktop profiles that mount the workbench bundle also ship a default
 * agent preset (`standard`). A base-only contract Host has only
 * `@deepseek-ai/dsh-base` plus the workbench bundle: the bundle enables
 * `agent-preset-registry` because the workbench children need it, but it
 * declares no default. `ctx.sessionController.create` then fails with
 * `agent-preset/no-default`, and that is the call a Workspace import binds a
 * Domain Lead through.
 *
 * Give the bundle Host a contract-only default. It carries the prompt sections
 * the standard profile gives its Domain Lead and mounts no tool registry of its
 * own, so the Agent keeps the base Host's nearest native root and its tools.
 * Only bundle Hosts get it: hosts that mount the plugin module directly manage
 * their own preset registry.
 */
const BUNDLE_DEFAULT_PRESET_PATCH = `- id: agent-preset-registry
  config:
    default: contract-default
- insert:
    - id: preset-contract-default
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: contract-default
        name: Contract Host default
        description: Base-only Host default for Session-controller-created Domain Leads.
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a coding agent powered by the {{model}} model.
          - id: progress-updates
            name: '@deepseek-ai/dsh-progress-updates'
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
`

/**
 * Boot a temporary profile based on the official base bundle plus the real
 * workspace registry/controller needed by the plugin's later tickets.
 * @param options - set `bundle` to load the local package as an official
 * profile bundle instead of mounting its module directly (such a Host also gets
 * a contract-only default agent preset, since the bundle enables the registry
 * without one); set `home` to boot a later Host on an existing DSH home,
 * `keepHome` to leave a fresh temp home on disk for such a restart, and
 * `extraPatch` to append profile patch rows after the required service inserts
 * (used to exercise host settings such as the subagent delegation depth).
 * @returns the live Host context, installation path, and a cleanup function.
 */
export async function openRealHost(options = {}) {
  const workspace = process.cwd()
  const install = process.env.DSH_INSTALL_DIR
  if (install === undefined) throw new Error('DSH_INSTALL_DIR is not set; run this through the DSH runtime')
  const previousHome = process.env.DSH_HOME
  const home = typeof options.home === 'string'
    ? options.home
    : await mkdtemp(join(workspace, '.host-test-'))
  await mkdir(home, { recursive: true })
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = join(home, 'agents-home')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  process.env.DSH_PERMISSION_MODE = 'danger-full-access'
  delete process.env.DSH_PROFILE
  delete process.env.DSH_PROFILE_DIR

  const profileDir = join(home, 'profiles', 'contract')
  await mkdir(profileDir, { recursive: true })
  const pluginDir = workspace
  const bundles = ['@deepseek-ai/dsh-base', ...(options.bundle === true ? ['dsh-superagent-workbench'] : [])]
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'contract',
    private: true,
    dsh: { profile: { bundles } },
    ...(options.bundle === true
      ? { dependencies: { 'dsh-superagent-workbench': `link:${pluginDir}` } }
      : {}),
  }, null, 2))
  if (options.bundle === true) {
    const profileModules = join(profileDir, 'node_modules')
    await mkdir(profileModules, { recursive: true })
    try {
      await symlink(pluginDir, join(profileModules, 'dsh-superagent-workbench'), 'dir')
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error
    }
  }
  await writeFile(join(profileDir, 'cordis.patch.yml'), `- insert:
    - id: workspace
      name: '@deepseek-ai/dsh-workspace'
    - id: workspace-controller
      name: '@deepseek-ai/dsh-api-workspace-controller'
    - id: connection
      name: '@deepseek-ai/dsh-client-connection'
      config:
        trustedHosts: []
    - id: file-upload
      name: '@deepseek-ai/dsh-client-file-upload'
    - id: session-controller
      name: '@deepseek-ai/dsh-api-session-controller'
- id: agent-default-model
  config:
    provider: harness-fake
    model: fake-model
${options.bundle === true ? BUNDLE_DEFAULT_PRESET_PATCH : ''}${typeof options.extraPatch === 'string' ? `${options.extraPatch.trimEnd()}\n` : ''}`)

  const { runProfile } = await import(pathToFileURL(join(install, 'lib', 'profile-boot.js')).href)
  const { createLaunchEnvironmentSnapshot } = await import(
    pathToFileURL(join(install, '..', 'dsh-launch-environment', 'lib', 'index.js')).href
  )
  const values = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined))
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values }])
  const { ctx, shutdown } = await runProfile({
    environment,
    profile: 'contract',
    patchFiles: [],
    args: [],
  })

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      await shutdown.shutdown(0)
    } finally {
      // A nested Host restores the still-open Host's home that it replaced.
      // The ambient user home is never restored: Host work that settles after
      // close() must stay inside this process's temporary test homes.
      process.env.DSH_HOME = previousHome === undefined || previousHome === ambientDshHome
        ? await processIsolatedDshHome(workspace)
        : previousHome
      if (options.keepHome !== true) await rm(home, { recursive: true, force: true })
    }
  }

  return { ctx, workspace, install, home, close }
}
