/**
 * Host-side plugin-level settings operations (superagent-settings/01).
 *
 * The Superagent Settings page edits two plugin/profile-level values that do
 * not belong to any Workspace or Session:
 *
 * 1. **Quiet hours** — the global `enabled` / `start` / `end` setting in the
 *    existing `notification-quiet-hours.json` (`NotificationQuietHoursStore`).
 *    Validation, the `HH:MM` clock, cross-midnight windows, the rejection of
 *    `start === end` and `digestAt` following `end` are the existing quiet-hours
 *    semantics; the notification policy keeps reading the very same file.
 * 2. **Controller Feishu binding** — the existing Workbench-owned
 *    `controller-feishu-binding.json` (`ControllerFeishuBindingStore`) through
 *    the owner-settings binding path: same dedicated-bot profile, same
 *    current-controller target, same p2p candidate discovery and the same
 *    bind / rebind / unbind behaviour as the controller command.  Without a
 *    current controller the status stays readable, bind is refused and unbind
 *    still persists the explicit unbound marker.
 *
 * **Boundary.** These operations are not model tools and are not ordinary
 * command actions: nothing here is registered with the tool registry or the
 * command registry, and no function is reachable by a model directly.  They
 * take no `sessionId` and never create, select or impersonate a Session.  The
 * Host settings route that carries them is responsible for enforcing owner
 * authorization; these functions perform the plugin-level read / write only.
 *
 * **Compatibility.** Both files and their formats are reused as-is: nothing is
 * migrated or reset, an existing binding or saved quiet-hours value stays in
 * effect, and a save only replaces the `enabled` / `start` / `end` fields.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  ControllerFeishuBindingStore,
  controllerFeishuBindingHostSettings,
  createControllerFeishuBindingOwnerSettings,
} from './controller-feishu-binding.js'
import type {
  ControllerFeishuBindingOwnerSettings,
  ControllerFeishuBindingOwnerSettingsOptions,
} from './controller-feishu-binding.js'
import {
  DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS,
} from './notification-quiet-hours.js'
import type { NotificationQuietHoursSettings } from './notification-quiet-hours.js'
import type { NotifySubprocessRuntime } from './notification-lark.js'
import { NotificationQuietHoursStore } from './notification-store.js'
import { PortfolioControllerStore } from './portfolio-controller.js'

/** Input accepted by a quiet-hours save; only these three fields are writable. */
export interface PluginQuietHoursSaveInput {
  /** Global switch: false uses the daytime rules for every chat. */
  enabled: boolean
  /** Local start time (`HH:MM`), inclusive. */
  start: string
  /** Local end time (`HH:MM`), exclusive; `start > end` crosses midnight. */
  end: string
}

/** Result of reading the global quiet-hours setting. */
export interface PluginQuietHoursView {
  action: 'quiet-hours'
  /** The saved setting, or the existing defaults when nothing was saved yet. */
  settings: NotificationQuietHoursSettings
  /** Always equal to `settings.end` (`digestAt` follows `end`). */
  digestAt: string
  /** False when no `notification-quiet-hours.json` exists yet (defaults shown). */
  stored: boolean
  message: string
}

/** Result of saving the global quiet-hours setting. */
export interface PluginQuietHoursSaveResult {
  action: 'quiet-hours-set'
  /** The canonical validated setting that was written. */
  settings: NotificationQuietHoursSettings
  /** Always equal to `settings.end`. */
  digestAt: string
  stored: true
  message: string
}

/** The quiet-hours subset of the plugin settings operations. */
export interface PluginQuietHoursOperations {
  /** Read the current setting (never creates or modifies the file). */
  read(): Promise<PluginQuietHoursView>
  /**
   * Validate and persist `enabled` / `start` / `end`.  Invalid values throw
   * the existing `QuietHoursSettingsError` and leave the file untouched.
   */
  save(input: PluginQuietHoursSaveInput): Promise<PluginQuietHoursSaveResult>
}

/**
 * The Host-side plugin settings operations: quiet hours and the controller
 * Feishu binding.  No method takes a `sessionId` or an acting Agent.
 */
export interface PluginSettingsOperations {
  readonly quietHours: PluginQuietHoursOperations
  /** Owner-settings binding path (`ControllerFeishuBindingOwnerSettings`). */
  readonly feishuBinding: ControllerFeishuBindingOwnerSettings
}

/** Options of `createPluginSettingsOperations`. */
export interface PluginSettingsOperationsOptions {
  /** Quiet-hours store; defaults to the plugin data `notification-quiet-hours.json`. */
  quietHoursStore?: NotificationQuietHoursStore
  /** Binding store; defaults to the plugin data `controller-feishu-binding.json`. */
  bindingStore?: ControllerFeishuBindingStore
  /** `notify.larkCli.profile`; empty means no dedicated bot is configured. */
  profile: string | (() => string)
  /** `notify.larkCli.command`; undefined falls back to the `lark-cli` default. */
  command?: string
  /** The Host's subprocess service (`ctx.subprocess`). */
  subprocess?: NotifySubprocessRuntime
  timeoutMs?: number
  cwd?: string
  /**
   * Current Portfolio Controller Session id, or a reader of
   * `portfolio-controller.json`.  Omitted / empty means no current controller:
   * binding status stays readable, bind is refused and unbind still persists
   * the explicit unbound marker.
   */
  controllerSessionId?: ControllerFeishuBindingOwnerSettingsOptions['controllerSessionId']
  /** Injectable clock for deterministic binding timestamps. */
  now?: () => number | string | Date
}

function createPluginQuietHoursOperations(
  store: NotificationQuietHoursStore,
): PluginQuietHoursOperations {
  return {
    async read() {
      const stored = await store.read()
      const settings = stored ?? { ...DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS }
      return {
        action: 'quiet-hours',
        settings,
        digestAt: settings.end,
        stored: stored !== undefined,
        message: stored === undefined
          ? 'No quiet-hours setting has been saved; the defaults are enabled, 22:00–08:00.'
          : 'The global quiet-hours setting is stored in the plugin data directory.',
      }
    },

    async save(input) {
      const settings = await store.save(input)
      return {
        action: 'quiet-hours-set',
        settings,
        digestAt: settings.end,
        stored: true,
        message: `Quiet hours saved: ${settings.enabled ? 'enabled' : 'disabled'}, `
          + `${settings.start}–${settings.end}; the next notification submit or tick uses them immediately.`,
      }
    },
  }
}

/**
 * Create the plugin-level settings operations.
 *
 * The quiet-hours side reuses `NotificationQuietHoursStore` against the existing
 * global file, so a save is picked up by the notification policy on its next
 * submit / tick and survives a restart.  The binding side reuses the shared
 * binding core through `createControllerFeishuBindingOwnerSettings`: no caller
 * Session is needed, the destination is still the current controller role, and
 * all bind / rebind / unbind validation and readable failures are unchanged.
 * @param options - stores, dedicated-bot profile, lark-cli access and controller reader.
 * @returns the quiet-hours and owner-settings binding operations.
 */
export function createPluginSettingsOperations(
  options: PluginSettingsOperationsOptions,
): PluginSettingsOperations {
  const quietHoursStore = options.quietHoursStore ?? new NotificationQuietHoursStore()
  const bindingStore = options.bindingStore ?? new ControllerFeishuBindingStore()
  return {
    quietHours: createPluginQuietHoursOperations(quietHoursStore),
    feishuBinding: createControllerFeishuBindingOwnerSettings({
      store: bindingStore,
      profile: options.profile,
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.controllerSessionId === undefined ? {} : { controllerSessionId: options.controllerSessionId }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
  }
}

/**
 * Build the plugin settings operations from a live Host context.
 *
 * The dedicated-bot profile / lark-cli command are read from the plugin's
 * validated `notify.larkCli` Config (the same reader the controller command
 * and read route use), the subprocess service from the Host, and the current
 * controller from `portfolio-controller.json` on every call.  The stores use
 * the existing plugin data files.  A missing context still yields readable
 * operations: no dedicated-bot profile and no current controller, with status
 * readable and unbind still writing the explicit unbound marker.
 * @param ctx - Host context the plugin was applied with.
 * @returns settings operations for the owner-facing Host settings route.
 */
export function createHostSettingsOperations(ctx: Context | undefined): PluginSettingsOperations {
  const settings = controllerFeishuBindingHostSettings(ctx)
  const subprocess = ctx === undefined ? undefined : ctx.get('subprocess')
  return createPluginSettingsOperations({
    profile: settings.profile,
    ...(settings.command === undefined ? {} : { command: settings.command }),
    ...(subprocess === undefined ? {} : { subprocess }),
    controllerSessionId: async () => (await new PortfolioControllerStore().read()).controller?.sessionId,
  })
}
