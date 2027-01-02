/**
 * Superagent Workbench Host entry.
 *
 * Provides the shared Workspace entry operations through the model-facing
 * `superagent_workspace` tool, the panel's session command (writes and claims),
 * and the optional read-only WebServer route for panel reads.
 *
 * `apply()` only validates Config, builds the cross-domain `shared` handles,
 * calls the four by-domain registrations and installs the central role policy
 * and auto-scheduler. The domain implementations live in
 * `src/register/<domain>.ts`; this module re-exports their public surface so
 * callers keep the same import path and API.
 */

import type { Context } from '@deepseek-ai/cordis'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Config } from './config.js'
import { Config as ConfigSchema } from './config.js'
import {
  completeDeferredRegistrations,
  createRegisterShared,
  requirePortfolioRegistration,
  requireTasksRegistration,
  requireWorkspaceRegistration,
} from './register/shared.js'
import type { RegisterShared } from './register/shared.js'
import { registerWorkspace } from './register/workspace.js'
import { registerTasks } from './register/tasks.js'
import { registerRuns } from './register/runs.js'
import { registerPortfolio } from './register/portfolio.js'
import { createPortfolioAutoScheduler } from './portfolio-auto-schedule.js'
import { createAgentSessionNotificationDeliverer } from './session-notifications.js'
import { hostLanguage } from './host-language.js'
import {
  orchestratorScopes,
  readOrchestratorFailures,
  refreshOrchestratorScopesFromGrants,
  restoreOrchestratorScope,
} from './orchestrator.js'
import {
  portfolioControllerScopes,
  refreshPortfolioControllerScopes,
} from './portfolio-controller.js'
import { workspaceRunStateKey } from './workspace-run.js'
import { createFeatureStateReader, registerFeatureStateTools } from './feature-state-tools.js'
import { registerWorkspaceRetroSkill } from './skills.js'
import { registerRetroTools } from './retro-tools.js'
import { migratePlanningSessionKeys } from './planning-session-migration.js'
import { uniqueBoundWorkspace } from './domain-lead-binding.js'
import { NotificationQuietHoursStore, NotificationStore, notificationNeedsSend } from './notification-store.js'
import { HumanDecisionStore } from './human-decisions.js'
import { DeliverySummaryStore } from './delivery-notes.js'
import {
  ControllerFeishuBindingStore,
  createControllerFeishuConversationDirectory,
  initializeControllerFeishuBinding,
} from './controller-feishu-binding.js'
import { migrateControllerFeishuNotificationTargets } from './controller-feishu-binding-migration.js'
import {
  CONTROLLER_FEISHU_SERVICE_NAME,
  createControllerFeishuChannel,
  createControllerFeishuReplySender,
} from './controller-feishu-channel.js'
import { createControllerFeishuCommandBridge } from './controller-feishu-commands.js'
import {
  composeCardCallbackHandlers,
  createControllerFeishuQuestionBridge,
} from './controller-feishu-questions.js'
import { createControllerFeishuApprovalBridge } from './controller-feishu-approvals.js'
import type { ControllerFeishuApprovalEventSource } from './controller-feishu-approvals.js'
import { createNotifyOperations, NOTIFY_OPERATIONS_SERVICE_NAME } from './notify-operations.js'
import type { NotifyOperations } from './notify-operations.js'
import { registerNotifyTools } from './notification-tools.js'
import { createToolNotifyTransport } from './notification-transport.js'
import type { NotifyTransportMessage } from './notification-transport.js'
import { createLarkCliNotifyTransport } from './notification-lark.js'
import { createNotificationSender, NOTIFY_SENDER_SERVICE_NAME } from './notification-send.js'
import {
  createCardRoutingNotifyTransport,
  createLarkCliCardMessageUpdater,
  createLarkCliInteractiveCardTransport,
} from './notification-card.js'
import {
  createLarkCliCardUpdater,
  createLarkCliOperatorNameResolver,
  createNeedsHumanCardCallbackConsumer,
  createNeedsHumanCardCallbackHandler,
  NEEDS_HUMAN_CARD_CALLBACK_SERVICE_NAME,
} from './notification-card-callback.js'
import type { NeedsHumanCardCallbackConsumer } from './notification-card-callback.js'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { createNotificationPolicy, createNotificationPolicyTickThrottle, NOTIFY_POLICY_SERVICE_NAME } from './notification-policy.js'
import {
  createNotificationObserver,
  installNotificationObserver,
  NOTIFY_OBSERVER_SERVICE_NAME,
} from './notification-observer.js'
import { renderRtkBashEnvScript } from './rtk-bash-env.js'
import { createHostSettingsOperations } from './settings-operations.js'
import { registerSettingsRoute } from './settings-route.js'

export { Config } from './config.js'
export * from './register/workspace.js'
export * from './register/tasks.js'
export * from './register/runs.js'
export * from './register/portfolio.js'
export * from './feature-state.js'
export * from './feature-state-tools.js'
export * from './retro-ledger.js'
export * from './retro-tools.js'
export * from './notification-events.js'
export * from './notification-observer.js'
export * from './notification-policy.js'
export * from './notification-render.js'
export * from './notification-send.js'
export * from './notification-transport.js'
export * from './notification-lark.js'
export * from './notification-card.js'
export * from './notification-card-callback.js'
export * from './session-notifications.js'
export * from './delivery-notes.js'
export * from './controller-feishu-binding.js'
export * from './controller-feishu-binding-migration.js'
export * from './controller-feishu-channel.js'
export * from './controller-feishu-commands.js'
export * from './controller-feishu-questions.js'
export * from './controller-feishu-approvals.js'
export * from './settings-route.js'

/** Cordis plugin name. */
export const name = 'superagent-workbench'

/** Host services this bundle needs before it activates. */
export const inject = [
  'agents',
  'commands',
  'sessionController',
  'sessionQuery',
  'skills',
  'subagents',
  'subprocess',
  'tools',
  'tokenMeter',
  'userQuestions',
  'workspaceRegistry',
  'workingDirectory',
] as const

/**
 * Mount the plugin's Workspace operations and their tool and command entries.
 * @param ctx - real DSH Host context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  // The loader validates Config, but direct mounting must not silently accept a
  // hand-built invalid object and fall back to defaults.
  const effective = ConfigSchema(config)
  if (effective.run.heartbeatIntervalMs >= effective.run.heartbeatTimeoutMs) {
    throw new Error(
      'superagent-workbench: Config run.heartbeatIntervalMs must be less than run.heartbeatTimeoutMs; '
        + `got ${effective.run.heartbeatIntervalMs}ms and ${effective.run.heartbeatTimeoutMs}ms.`,
    )
  }

  if (effective.rtk.enabled) await installRtkBashEnv(ctx)

  // One-off rewrite of the old Domain Lead field name in the two plugin
  // data files. Every read below uses only `planningSessionId`; this keeps the
  // existing Workspace bindings valid without adding a compatibility branch.
  try {
    const migrated = await migratePlanningSessionKeys()
    if (migrated.workspaces + migrated.runs > 0) {
      ctx.logger.info(
        'superagent: migrated planningSessionId on %d Workspace record(s) and %d run record(s)',
        migrated.workspaces,
        migrated.runs,
      )
    }
  } catch (error) {
    ctx.logger.warn('superagent: migrating the Domain Lead field names failed: %o', error)
    throw error
  }

  const shared = createRegisterShared(ctx, effective)

  // superagent-settings/02: the owner-only Settings route. It is registered on
  // the optional WebServer only; a base-only Host never runs the injection and
  // keeps every command and read capability. The snapshot comes from this
  // fiber's validated effective Config, and the operations are the session-free
  // plugin-level settings operations (quiet hours + current-controller Feishu
  // binding). No Session, tool or command action is created here.
  registerSettingsRoute(ctx, {
    operations: createHostSettingsOperations(ctx),
    config: effective,
  })

  // Central role policy (orchestrator / Portfolio Controller identity). It is
  // installed before the domain registrations so the orchestrator restore
  // listener precedes every domain's Worker visibility listener.
  await installRolePolicyBootstrap(ctx)

  registerWorkspace(ctx, shared)
  registerTasks(ctx, shared)
  registerRuns(ctx, shared)
  registerPortfolio(ctx, shared)
  completeDeferredRegistrations(shared)

  // One-off, idempotent migration of the Session history written before the
  // fixed-orchestrator model: adopt each feature's most recent legacy
  // orchestrator as its fixed Session, archive the older orchestrators and
  // their Workers, and backfill the leftover Sessions of already-archived
  // features. The migration checks the Host archive set before every call, so
  // it is safe to run on every startup. A failure only logs: the delegate
  // path retries the same per-feature migration on demand.
  try {
    const migration = await requireWorkspaceRegistration(shared).workspaceOperations.migrateLegacySessions()
    if (migration.adoptedOrchestrators.length > 0 || migration.archivedSessionIds.length > 0) {
      ctx.logger.info(
        'superagent: legacy session migration adopted %d orchestrator(s) and archived %d Session(s)',
        migration.adoptedOrchestrators.length,
        migration.archivedSessionIds.length,
      )
    }
  } catch (error) {
    ctx.logger.warn('superagent: legacy session migration failed: %o', error)
  }

  // Feature state has two read-only entries that share one implementation:
  // the model-facing `superagent_status` tool registered here, and the panel
  // read route's `action=state` (registered with the workspace read route
  // above). Both wrap `createFeatureStateReader` -> feature-state.ts.
  const featureStateReader = createFeatureStateReader(ctx, {
    workspace: requireWorkspaceRegistration(shared).workspaceOperations,
    tasks: requireTasksRegistration(shared).taskOperations,
  })
  registerFeatureStateTools(ctx, featureStateReader)

  // The human-only /workspace-retro skill and the Domain-Lead-only ledger
  // entry point. The skill is registered here (not by a domain register) so
  // it exists for every Session that can invoke it; Workers still never see
  // it because its id is in PLUGIN_SKILL_IDS. `superagent_retro` reuses the
  // one feature-state reader so its due window reads the same derivation.
  registerWorkspaceRetroSkill(ctx)
  registerRetroTools(ctx, {
    workspace: requireWorkspaceRegistration(shared).workspaceOperations,
    states: featureStateReader,
  })

  // The progress-notify runtime: ticket 01's subscriptions and dedupe memory,
  // ticket 02's event sender, needs-human-notifications/05's lark-cli transport
  // (the default) and the explicit-opt-in gateway tool fallback, and ticket
  // 04's model-written sentence for the delivery-complete kinds. Coalescing
  // (03) and quiet hours (05) live in the policy provided below; they publish
  // through this sender.
  //
  // The default transport calls the official lark-cli through the Host's
  // `ctx.subprocess` as the locally logged-in bot. It needs no habo-assistant
  // gateway entry, tool registration or Session binding; only a target chat
  // explicitly listed in `notify.larkCli.chatAllowlist` is sent to (an empty
  // list fails closed). `notify.larkCli.transport: 'tool'` keeps the old
  // `feishu_send_to_chat` path as an explicit opt-in fallback.
  //
  // The conversation directory is Workbench-owned (controller-feishu-channel/01):
  // it exposes only the current Portfolio Controller Session's persisted p2p
  // binding to the dedicated bot identified by `notify.larkCli.profile`. An
  // empty profile, an explicit unbind and any non-p2p target read as unbound.
  // On the first start without state, the binding is seeded from that bot's
  // current owner p2p; nothing here reads habo-assistant's gateway directory
  // or its binding data. The sender never throws: a missing lark-cli / login,
  // a non-zero exit or a timeout (or, for the opt-in tool transport, a missing
  // tool or Agent) logs one warning, records no state version and leaves
  // run/ticket state untouched, so a later attempt can still deliver.
  const language = hostLanguage(ctx)
  const larkCliConfig = effective.notify.larkCli
  const controllerFeishuBindingStore = new ControllerFeishuBindingStore()
  const conversationDirectory = createControllerFeishuConversationDirectory({
    store: controllerFeishuBindingStore,
    profile: () => larkCliConfig.profile,
    controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
  })
  // Persist the one-time initial binding before notification resolution starts.
  // A state on disk (bound or explicitly unbound) is never re-discovered, so
  // an explicit unbind survives every restart. Discovery failure writes
  // nothing and a later start may try again.
  try {
    const seeded = await initializeControllerFeishuBinding({
      store: controllerFeishuBindingStore,
      profile: larkCliConfig.profile,
      command: larkCliConfig.command,
      subprocess: ctx.get('subprocess'),
    })
    if (seeded.status === 'bound') {
      ctx.logger.info(
        'superagent: seeded the controller Feishu binding to p2p chat %s (profile %s)',
        seeded.binding?.conversation.chatId,
        larkCliConfig.profile,
      )
    } else if (seeded.status === 'discovery-failed' || seeded.status === 'state-invalid' || seeded.status === 'write-failed') {
      ctx.logger.warn('superagent: controller Feishu initial binding skipped: %s', seeded.message)
    }
  } catch (error) {
    ctx.logger.warn('superagent: controller Feishu initial binding failed: %o', error)
  }
  const notificationStore = new NotificationStore()
  // controller-feishu-channel/02: once the Workbench-owned controller binding
  // is usable for the configured dedicated-bot profile, move the stored
  // notification targets (subscriptions and the workspace-switch chat /
  // thread) to the bound p2p. Dedupe memory and pending entries are re-keyed
  // / re-targeted with it so a state version already sent is not sent again
  // and a waiting notification is not lost. With no profile, no binding or a
  // binding for another profile the notification data is not touched. Old
  // main-bot `cardActions` are deliberately not migrated. The migration is
  // idempotent: an already migrated state is a strict no-op.
  try {
    const targetMigration = await migrateControllerFeishuNotificationTargets({
      notificationStore,
      bindingStore: controllerFeishuBindingStore,
      profile: larkCliConfig.profile,
    })
    if (targetMigration.changed) {
      ctx.logger.info(
        'superagent: migrated notification targets to the controller Feishu p2p chat %s '
          + '(%d subscription(s), %d workspace switch(es), %d dedupe slot(s), %d pending notification(s))',
        targetMigration.targetChatId,
        targetMigration.subscriptions,
        targetMigration.workspaceSwitches,
        targetMigration.lastSent,
        targetMigration.pending,
      )
    }
  } catch (error) {
    ctx.logger.warn('superagent: migrating notification targets to the controller Feishu binding failed: %o', error)
  }
  // The decision ledger is read only by the "see details" callback: the main
  // card is rendered from the event alone, and the detail view may name the
  // ticket number and the escalation's handling record.
  const humanDecisionStore = new HumanDecisionStore()
  const baseNotificationOperations = createNotifyOperations({
    store: notificationStore,
    directory: conversationDirectory,
    language,
    // The notification target is the Portfolio Controller Session's own
    // dedicated-bot p2p binding, never the calling Domain Lead Session's own
    // binding. Both `superagent_notify` and the panel's workspace command
    // resolve through this one reader.
    controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
  })
  // For the default lark-cli transport the binding must not gate a send: the
  // transport decides sendability from chatAllowlist and the local CLI,
  // exactly as the spec's "no habo-assistant / no Session binding"
  // requirement says. Keep the Workbench-owned directory for subscription
  // resolution (`status` / `on` still resolve the controller's own p2p
  // binding), but derive needsSend from the notification state alone, so an
  // already-recorded target can send even when there is no binding right now.
  // The explicit-opt-in tool transport keeps the directory's canSend check.
  const notificationOperations: NotifyOperations = larkCliConfig.transport === 'tool'
    ? baseNotificationOperations
    : {
        ...baseNotificationOperations,
        async needsSend(key, version) {
          return notificationNeedsSend(await notificationStore.read(), key, version)
        },
      }
  // The panel's `superagent-workspace` command runs in the workspace domain,
  // which is registered before this notification runtime; publishing the
  // operations as a Host service lets the command handler read / write the
  // same objects without widening the workspace registration signature.
  ctx.provide(NOTIFY_OPERATIONS_SERVICE_NAME, notificationOperations)
  registerNotifyTools(ctx, {
    operations: notificationOperations,
    workspace: requireWorkspaceRegistration(shared).workspaceOperations,
    language,
  })
  // Top-level tool visibility follows the durable Domain Lead bindings. Load
  // that membership only after every plugin tool has been registered, including
  // status / hygiene / retro / notify above: one mask per live Session, and
  // restored Sessions are ready before the scheduler or any later startup work
  // can prompt them. Binding changes refresh through the same serial queue.
  try {
    await requireTasksRegistration(shared).workerPolicies.refreshTopLevelToolRoles()
  } catch (error) {
    ctx.logger.warn('superagent: loading Domain Lead tool visibility failed: %o', error)
  }
  const notificationTransport = larkCliConfig.transport === 'tool'
    ? createToolNotifyTransport({
        tools: ctx.tools,
        agent: async (message: NotifyTransportMessage) => {
          const binding = await conversationDirectory.resolve(message)
          if (binding !== undefined) {
            const bound = ctx.agents.get(SessionId(binding.sessionId))
            if (bound !== undefined) return bound
          }
          // The controller is the Host's fallback sender identity; the gateway
          // still refuses a chat it has not bound to that Session.
          const controller = await shared.portfolioControllerStore.read()
          const controllerSessionId = controller.controller?.sessionId
          return controllerSessionId === undefined
            ? undefined
            : ctx.agents.get(SessionId(controllerSessionId))
        },
      })
    : createCardRoutingNotifyTransport(
        createLarkCliNotifyTransport({
          subprocess: ctx.get('subprocess'),
          command: larkCliConfig.command,
          profile: larkCliConfig.profile,
          chatAllowlist: larkCliConfig.chatAllowlist,
        }),
        createLarkCliInteractiveCardTransport({
          subprocess: ctx.get('subprocess'),
          command: larkCliConfig.command,
          profile: larkCliConfig.profile,
          chatAllowlist: larkCliConfig.chatAllowlist,
        }),
      )

  // controller-feishu-channel/05: the Workbench-owned inbound channel for the
  // dedicated bot's bound owner p2p. It is built before the card callback
  // runtime so ticket 08's question bridge can read its Feishu turn origin;
  // its consumer is started below. The binding is read fresh for every event,
  // so a rebind applies at once and an unbind makes every inbound event
  // ignored without restarting the consumer.
  const controllerFeishuChannel = createControllerFeishuChannel({
    bindingStore: controllerFeishuBindingStore,
    profile: () => larkCliConfig.profile,
    controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
    prompt: (request, signal) => ctx.sessionController.prompt({
      requestId: brandString<SessionPromptRequest['requestId']>(request.requestId),
      sessionId: brandString<SessionPromptRequest['sessionId']>(request.sessionId),
      mode: 'queue',
      content: request.content,
    }, signal),
    subprocess: ctx.get('subprocess'),
    command: larkCliConfig.command,
    warn: (message, detail) => ctx.logger.warn(message, detail),
  })

  // needs-human-notifications/06: the opt-in interactive-card callback
  // runtime. `notify.larkCli.cardCallbacks` defaults to false. When it is on,
  // one persistent `lark-cli event consume card.action.trigger --as bot`
  // subprocess is owned by this plugin fiber: the sender marks card sending
  // available only after that child printed its ready marker, and while it is
  // not ready (startup, reconnect, fatal "not subscribed" / "app has no
  // published version") every needs-human notification keeps the 04 Markdown
  // text with its 1/2/3 options and logs one warning.
  let cardCallbackConsumer: NeedsHumanCardCallbackConsumer | undefined
  if (larkCliConfig.transport === 'lark-cli' && larkCliConfig.cardCallbacks) {
    const cardWarn = (message: string, detail?: unknown): void => ctx.logger.warn(message, detail)
    const cardHandler = createNeedsHumanCardCallbackHandler({
      store: notificationStore,
      chatAllowlist: larkCliConfig.chatAllowlist,
      sessionController: {
        prompt: (request, signal) => ctx.sessionController.prompt({
          requestId: brandString<SessionPromptRequest['requestId']>(request.requestId),
          sessionId: brandString<SessionPromptRequest['sessionId']>(request.sessionId),
          mode: 'queue',
          content: request.content,
        }, signal),
      },
      controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
      // authorization-card-run/02: the "act" choice of a current authorization
      // request is relayed as a Host requirement-handoff evidence card to the
      // Portfolio Controller instead of the ordinary user choice reply. The 01
      // entry lives on the portfolio operations published by registerPortfolio.
      handoffAuthorizationCardClick: input => (
        requirePortfolioRegistration(shared).portfolioControllerOperations.handoffAuthorizationCardClick(input)
      ),
      updateCard: createLarkCliCardUpdater({
        subprocess: ctx.get('subprocess'),
        command: larkCliConfig.command,
        profile: larkCliConfig.profile,
      }),
      // The selected card names the clicking operator instead of showing the
      // raw open_id. The lookup runs as the user identity via lark-cli's
      // contact +get-user; a failure only warns and the card falls back to
      // the localized "you" without delaying the injection that already ran.
      resolveOperatorName: createLarkCliOperatorNameResolver({
        subprocess: ctx.get('subprocess'),
        command: larkCliConfig.command,
        profile: larkCliConfig.profile,
      }),
      // A "see details" click reads the current request (for the ticket number
      // and the handling record) and re-detects a superseded card; the detail
      // message goes through the same lark-cli transport as every other text
      // notification, into the card's own chat.
      readDecision: async (requestId) => (await humanDecisionStore.read()).requests[requestId],
      sendDetail: (message) => notificationTransport.send({
        chatId: message.chatId,
        ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
        text: message.text,
        ...(message.card === undefined ? {} : { card: message.card }),
        idempotencyKey: message.idempotencyKey,
      }),
      warn: cardWarn,
    })
    // controller-feishu-channel/08: the single-select `ask_user_question`
    // bridge rides the one existing `card.action.trigger` consumer. Its
    // callback handler is composed in front of the needs-human handler: a
    // controller-question button click is answered by the bridge, every other
    // callback falls through to the needs-human handler unchanged (the bridge
    // returns `undefined` for a callback that is not its action kind). No
    // second card consumer is created.
    const questionBridge = createControllerFeishuQuestionBridge({
      isFeishuTurn: sessionId => controllerFeishuChannel.isFeishuTurn(sessionId),
      controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
      binding: () => controllerFeishuChannel.binding(),
      isCardConsumerReady: () => cardCallbackConsumer?.isReady() === true,
      sendCard: message => notificationTransport.send(message),
      // dl-human-questions/02: only a Session uniquely bound as a Workspace's
      // Domain Lead (the same 1:1 binding the role policy uses) may mirror an
      // explicitly marked decision question; ambiguous or absent bindings
      // fail closed to DSH only.
      isDomainLead: async (sessionId) => {
        const state = await shared.store.read()
        return uniqueBoundWorkspace(Object.values(state.workspaces), sessionId) !== undefined
      },
      // Ticket 01's by-message_id patch capability closes/marks the Feishu
      // card when the same request is answered first in DSH.
      updateCard: createLarkCliCardMessageUpdater({
        subprocess: ctx.get('subprocess'),
        command: larkCliConfig.command,
        profile: larkCliConfig.profile,
        chatAllowlist: larkCliConfig.chatAllowlist,
      }),
      language,
      warn: cardWarn,
    })
    // controller-feishu-channel/10: the `approval/request` bridge rides the
    // same one `card.action.trigger` consumer. Every approval that is not a
    // Feishu-originated controller turn is delegated with `next()`; a
    // Feishu-originated controller turn gets an "Allow once / Reject" card
    // resolving the real ApprovalOutcome. Calls are composed with the
    // question bridge and the needs-human handler, never a second consumer.
    const approvalBridge = createControllerFeishuApprovalBridge({
      isFeishuTurn: sessionId => controllerFeishuChannel.isFeishuTurn(sessionId),
      controllerSessionId: async () => (await shared.portfolioControllerStore.read()).controller?.sessionId,
      binding: () => controllerFeishuChannel.binding(),
      isCardConsumerReady: () => cardCallbackConsumer?.isReady() === true,
      sendCard: message => notificationTransport.send(message),
      language,
      warn: cardWarn,
    })
    const cardHandlerChain = composeCardCallbackHandlers(questionBridge, approvalBridge, cardHandler)
    const consumer = createNeedsHumanCardCallbackConsumer({
      subprocess: ctx.get('subprocess'),
      handler: cardHandlerChain,
      command: larkCliConfig.command,
      profile: larkCliConfig.profile,
      warn: cardWarn,
    })
    cardCallbackConsumer = consumer
    ctx.provide(NEEDS_HUMAN_CARD_CALLBACK_SERVICE_NAME, consumer)
    ctx.effect(() => () => consumer.stop(), 'superagent: notification card callback consumer')
    // Only a Feishu-originated Portfolio Controller turn is taken over; any
    // other request (or an unsupported shape) calls next() and stays with the
    // ordinary DSH answerers. `prepend` keeps this bridge outermost even when
    // the bundled `@deepseek-ai/dsh-api-remotes` forwarder was registered
    // first (the Web/Desktop bundle order): a Domain Lead decision then shows
    // in Feishu while the same request is still forwarded to native DSH, and
    // `next()` reaches that forwarder when this bridge delegates. Only this
    // listener is prepended; `approval/request` below keeps its order.
    ctx.on('user-questions/request', (request, next) => questionBridge.handleRequest(request, next), { prepend: true })
    ctx.effect(() => () => questionBridge.dispose(), 'superagent: controller Feishu question bridge')
    // controller-feishu-channel/10: the DSH `approval/request` waterfall is a
    // second event key (not a second card consumer). The structural event
    // source keeps this module independent of the optional approval package
    // that types the Cordis `events` entry.
    const approvalEventSource = ctx as unknown as ControllerFeishuApprovalEventSource
    approvalEventSource.on('approval/request', (request, next) => approvalBridge.handleRequest(request, next))
    ctx.effect(() => () => approvalBridge.dispose(), 'superagent: controller Feishu approval bridge')
    consumer.start()
    // controller-feishu-channel/09: while a controller question is waiting, a
    // text message of the bound p2p is that question's `custom` answer, not an
    // ordinary human message. The channel owns it when the bridge returns true;
    // anything else still falls through to the normal queue prompt.
    ctx.effect(
      () => controllerFeishuChannel.registerInboundTextHandler(inbound => questionBridge.handleInboundText(inbound)),
      'superagent: controller Feishu question inbound text',
    )
  }
  // controller-feishu-channel/11: bound-p2p human text may be a real DSH human
  // slash command. The bridge asks the DSH commands registry (through
  // `ctx.commands.execute`, never a local name list) to run the exact line as
  // the human input on the current controller Agent; a name or syntax the
  // registry does not admit falls through to the ordinary queue prompt. A
  // command's success / error text is replied to the same Feishu message, and
  // the model turn a command starts is marked as Feishu-originated for tickets
  // 08 / 10. It is registered after the question handler above, so a waiting
  // native question still owns inbound text as its custom answer (ticket 09);
  // it is registered even without card callbacks. No tool or permanent button
  // is added.
  const controllerFeishuCommands = createControllerFeishuCommandBridge({
    execute: async (request) => {
      // The commands registry runs against the exact controller Agent. A cold
      // Session is resumed through the same Session Controller seam the
      // ordinary prompt path uses; an unresolvable Session is a readable
      // command error reply, not a silent drop.
      const resolved = await ctx.sessionController.resolveAgent(SessionId(request.sessionId))
      if ('error' in resolved) {
        throw new Error(
          `the controller Session ${request.sessionId} could not be resolved for the command: `
            + `${resolved.error.code}: ${resolved.error.message}`,
        )
      }
      return ctx.commands.execute(resolved.agent, request.line, [], request.signal)
    },
    reply: createControllerFeishuReplySender({
      subprocess: ctx.get('subprocess'),
      command: larkCliConfig.command,
      profile: () => larkCliConfig.profile,
    }),
    channel: controllerFeishuChannel,
    binding: () => controllerFeishuChannel.binding(),
    warn: (message) => ctx.logger.warn(message),
  })
  ctx.effect(
    () => controllerFeishuChannel.registerInboundTextHandler(
      inbound => controllerFeishuCommands.handleInboundText(inbound),
    ),
    'superagent: controller Feishu human command bridge',
  )
  // controller-feishu-channel/05: the Workbench-owned inbound channel for the
  // dedicated bot's bound owner p2p. It starts one persistent
  // `lark-cli event consume im.message.receive_v1 --as bot` consumer (through
  // the same `ctx.subprocess` as the card callback consumer, but for a
  // different EventKey: `card.action.trigger` is untouched) only when the
  // dedicated-bot profile is configured and ticket 01 has a usable controller
  // binding. The binding is read fresh for every event, so a rebind applies at
  // once and an unbind makes every inbound event ignored without restarting
  // the consumer. Accepted text/post messages of the bound p2p chat are
  // deduped by durable message_id and injected with sessionController.prompt
  // in `queue` mode, in arrival order, without interrupting the current turn.
  ctx.provide(CONTROLLER_FEISHU_SERVICE_NAME, controllerFeishuChannel)
  ctx.on('session/event', (session, event) => {
    controllerFeishuChannel.observeSessionEvent(String(session.id), event)
  }, { global: true })
  ctx.effect(() => () => controllerFeishuChannel.stop(), 'superagent: controller Feishu inbound channel')
  try {
    if (await controllerFeishuChannel.start()) {
      ctx.logger.info('superagent: started the controller Feishu im.message.receive_v1 consumer')
    }
  } catch (error) {
    ctx.logger.warn('superagent: starting the controller Feishu inbound channel failed: %o', error)
  }
  const notificationSender = createNotificationSender({
    store: notificationStore,
    operations: notificationOperations,
    transport: notificationTransport,
    language,
    warn: (message, detail) => ctx.logger.warn(message, detail),
    ...(cardCallbackConsumer === undefined
      ? {}
      : { cards: { isReady: () => cardCallbackConsumer?.isReady() === true } }),
    // notification-experience/15: the same by-message-id lark-cli card update
    // capability the question bridge uses lets a new card invalidate the
    // previous unanswered card in place. The explicit-opt-in gateway-tool
    // transport has no card update capability, so that old path keeps working
    // without this optional dependency.
    ...(larkCliConfig.transport === 'tool'
      ? {}
      : {
          updateCard: createLarkCliCardMessageUpdater({
            subprocess: ctx.get('subprocess'),
            command: larkCliConfig.command,
            profile: larkCliConfig.profile,
            chatAllowlist: larkCliConfig.chatAllowlist,
          }),
        }),
  })
  ctx.provide(NOTIFY_SENDER_SERVICE_NAME, notificationSender)

  // Ticket 03's policy sits between detection and that sender: a ten-minute
  // coalescing window per feature plus a per-chat token bucket. Ticket 05
  // adds the quiet-hours window on the same pending buffer. It starts no
  // timer of its own; `startPortfolioAutoScheduler` hands its `tick` to the
  // already-running one-second scheduler interval below through a one-minute
  // throttle. That keeps the scheduler's own cadence unchanged while due
  // windows, token refill and the morning digest run at most a minute late.
  // Event detection and `submitAll` stay immediate mutation-driven triggers.
  const notificationQuietHoursStore = new NotificationQuietHoursStore()
  const notificationPolicy = createNotificationPolicy({
    store: notificationStore,
    operations: notificationOperations,
    sender: notificationSender,
    config: effective.notify,
    quietHoursStore: notificationQuietHoursStore,
    warn: (message, detail) => ctx.logger.warn(message, detail),
  })
  ctx.provide(NOTIFY_POLICY_SERVICE_NAME, notificationPolicy)

  // The event-detection half of the notification runtime: it assembles the
  // observation from the durable Task / run / review / orchestrator-failure
  // state, detects the events and hands them to the policy above. The Host's
  // state-transition hooks call this installed observer directly (there is no
  // periodic event scan). The startup reconcile is the one scan the feature
  // does: it silently seeds the first wiring run's baseline and afterwards
  // submits only state versions that `lastSent` has not seen.
  const notificationObserver = createNotificationObserver({
    tasks: requireTasksRegistration(shared).taskOperations,
    // The second human-decision source (human-friendly-notifications/05): the
    // derived `authorization` need-you row. The Task operations answer it with
    // the same predicates the row uses and write the system-authored four
    // lines; the read grants nothing.
    authorization: requireTasksRegistration(shared).taskOperations,
    runs: shared.runStore,
    reviews: shared.finalReviewStore,
    workspaces: shared.store,
    notifications: notificationStore,
    decisions: humanDecisionStore,
    repairRequests: shared.repairRequestStore,
    deliverySummaries: new DeliverySummaryStore(),
    policy: notificationPolicy,
    failures: () => readOrchestratorFailures(),
    warn: (message, detail) => ctx.logger.warn(message, detail),
  })
  ctx.provide(NOTIFY_OBSERVER_SERVICE_NAME, notificationObserver)
  ctx.effect(() => installNotificationObserver(notificationObserver), 'superagent: notification observer')

  // The auto-scheduler reads all four domains' operations, so it starts after
  // they registered; the portfolio operations read its snapshot on demand. Its
  // existing one-second tick also drives the notification policy, which is why
  // the policy never creates a timer; the throttle is the only thing slowed to
  // once a minute, never the scheduler itself.
  const throttledNotificationTick = createNotificationPolicyTickThrottle(
    input => notificationPolicy.tick(input),
  )
  startPortfolioAutoScheduler(ctx, shared, throttledNotificationTick)
  installOrchestratorScopeLifecycle(ctx, shared)

  try {
    const reconciled = await notificationObserver.reconcile()
    if (reconciled.seededVersions > 0) {
      ctx.logger.info(
        'superagent: seeded %d notification baseline state version(s) without sending',
        reconciled.seededVersions,
      )
    }
  } catch (error) {
    ctx.logger.warn('superagent: the notification startup reconcile failed: %o', error)
  }
}

/**
 * Install the rtk BASH_ENV hook for the lifetime of this plugin fiber.
 *
 * The script is written under the plugin data directory and the Host
 * process's own `BASH_ENV` is pointed at it, so every DSH bash child (domain
 * lead, controller, orchestrator and Worker) inherits the hook. The script
 * sources the `BASH_ENV` that was active before this apply, keeping any
 * existing startup file's behaviour. An existing value that already points at
 * this plugin's script is not chained to itself.
 * @param ctx - real DSH Host context.
 */
async function installRtkBashEnv(ctx: Context): Promise<void> {
  const scriptPath = dshPath('data', 'dsh-superagent-workbench', 'rtk-bash-env.sh')
  const previousBashEnv = process.env.BASH_ENV
  const chained = previousBashEnv === undefined || previousBashEnv === '' || previousBashEnv === scriptPath
    ? undefined
    : previousBashEnv
  const script = renderRtkBashEnvScript({ previousBashEnv: chained })
  // Write through a sibling temp file so a bash child never sources a
  // half-written hook while the Host is applying or reloading the plugin.
  await mkdir(dirname(scriptPath), { recursive: true })
  const temporaryPath = `${scriptPath}.${process.pid}.tmp`
  await writeFile(temporaryPath, script, 'utf8')
  await rename(temporaryPath, scriptPath)

  process.env.BASH_ENV = scriptPath

  // macOS bash 3.2 skips BASH_ENV for a socket stdin when the shell level is
  // below 2 after its own increment (an inherited SHLVL of 0 or absent). Node's
  // stdio pipes are sockets and an Electron Host commonly has no SHLVL, so
  // raise it for the children while the hook is installed.
  const previousShlvl = process.env.SHLVL
  const numericShlvl = previousShlvl === undefined || previousShlvl === '' ? Number.NaN : Number(previousShlvl)
  const raisedShlvl = !(Number.isFinite(numericShlvl) && numericShlvl >= 1)
  if (raisedShlvl) process.env.SHLVL = '1'

  ctx.effect(() => () => {
    if (process.env.BASH_ENV === scriptPath) {
      if (previousBashEnv === undefined) delete process.env.BASH_ENV
      else process.env.BASH_ENV = previousBashEnv
    }
    if (raisedShlvl && process.env.SHLVL === '1') {
      if (previousShlvl === undefined) delete process.env.SHLVL
      else process.env.SHLVL = previousShlvl
    }
  }, 'superagent: rtk BASH_ENV hook')
}

/**
 * Central role policy: the orchestrator and the Portfolio Controller are role
 * memberships that cut across the domains, so they stay here instead of in one
 * domain register.
 *
 * It must run before the four domain registers. Every tool registration adds a
 * Worker visibility listener on `agent/created` that consults
 * `orchestratorScopes`; `agent/created` is dispatched serially, so the restore
 * listener has to be registered first for a cold-resumed orchestrator to be in
 * its role before those listeners decide to hide plugin tools from it.
 * @param ctx - real DSH Host context.
 */
async function installRolePolicyBootstrap(ctx: Context): Promise<void> {
  portfolioControllerScopes.clear()
  void refreshPortfolioControllerScopes().catch((error: unknown) => {
    ctx.logger.warn('superagent: reading the Portfolio Controller identity failed: %o', error)
  })
  // A Host restart dropped the in-memory orchestrator scopes. The durable
  // run grants still name every orchestrator Session (`orchestrator`), so
  // rebuild the role membership from them before any restored Session can
  // call a tool; otherwise its whitelist guard would fall through.
  try {
    await refreshOrchestratorScopesFromGrants()
  } catch (error) {
    ctx.logger.warn('superagent: restoring orchestrator identities from the run grants failed: %o', error)
  }
  // The startup restore above is not the only door back in: the in-memory
  // scope is released again when a restored orchestrator turn is disposed.
  // Every later cold resume must re-derive the role from the same durable
  // grant before the Worker visibility and policy listeners read the scope.
  // This listener is registered before all of them, and `agent/created` is
  // dispatched serially, so the restored role is in place for that resume.
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return
    const sessionId = String(agent.id)
    if (orchestratorScopes.has(sessionId)) return
    try {
      await restoreOrchestratorScope(sessionId)
    } catch (error) {
      ctx.logger.warn('superagent: restoring the orchestrator identity of Session %s failed: %o', sessionId, error)
    }
  }, { global: true })
}

/**
 * Build, start and stop the central Portfolio auto-scheduler. It reads the
 * Portfolio Controller and authority stores, the Workspace and task
 * operations and the run / lease handles, so it belongs to no single domain.
 * @param ctx - real DSH Host context.
 * @param shared - shared handles and the domain registrations.
 */
function startPortfolioAutoScheduler(
  ctx: Context,
  shared: RegisterShared,
  onTick?: () => Promise<unknown> | void,
): void {
  const workspace = requireWorkspaceRegistration(shared).workspaceOperations
  const tasks = requireTasksRegistration(shared).taskOperations
  // Once the authority is active, the Host sweeps the authorized scope while the
  // controller is idle and wakes it with the exact ready pairs. The authority,
  // run records and grants stay the only durable scheduling state, so a Host
  // restart resumes the sweep instead of starting a duplicate run.
  const portfolioAutoScheduler = createPortfolioAutoScheduler({
    controller: shared.portfolioControllerStore,
    authorities: shared.runAuthorityStore,
    workspace,
    tasks,
    runs: shared.runStore,
    grants: shared.runGrantStore,
    leaseActive: async (workspaceRoot, feature) => {
      const snapshot = await shared.runActivity.snapshot(workspaceRoot, feature)
      return snapshot?.valid === true
    },
    // The readable unschedulable lines use the same zh/en copy as the panel.
    language: hostLanguage(ctx),
    ...(onTick === undefined ? {} : { onTick }),
    runtime: {
      agent: sessionId => ctx.agents.get(SessionId(sessionId)),
      // The wake is a non-user Host notification card delivered through the
      // ordinary Agent inbox: resolveAgent resumes a cold controller and
      // followup keeps queue semantics (a live turn is never steered).
      deliver: createAgentSessionNotificationDeliverer({
        resolveAgent: sessionId => ctx.sessionController.resolveAgent(sessionId),
      }),
      warn: (message, detail) => ctx.logger.warn(message, detail),
    },
  })
  // The portfolio operations read the snapshot through this same shared object.
  shared.autoSchedule = portfolioAutoScheduler
  portfolioAutoScheduler.start()
  ctx.effect(() => () => portfolioAutoScheduler.stop(), 'superagent: portfolio auto schedule')
}

/**
 * The other half of the central role policy: release an orchestrator scope
 * once its run no longer needs it, and release every scope on unload.
 * @param ctx - real DSH Host context.
 * @param shared - shared handles (the run store is read to decide a release).
 */
function installOrchestratorScopeLifecycle(ctx: Context, shared: RegisterShared): void {
  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = String(agent.id)
    const scope = orchestratorScopes.get(sessionId)
    if (scope === undefined) return undefined
    // A suspended orchestrator run keeps its scope: the Host will wake this
    // Session with a message and it must still resolve its grant/plan and keep
    // its scheduling-only tool policy. Release once the run is terminal.
    void shared.runStore.read().then((state) => {
      // A delegate may have registered a newer grant-bearing scope while this
      // asynchronous read was in flight (for example after the cold model sync
      // restored and disposed the child for maintenance). The old Agent's
      // disposal must never release that newer scope.
      if (orchestratorScopes.get(sessionId) !== scope) return
      const record = state.runs[workspaceRunStateKey(scope.workspace, scope.feature)]
      const keep = record !== undefined
        && record.grantId === scope.grantId
        && record.owner === sessionId
        && (record.status === 'waiting-integration'
          || record.status === 'waiting-review'
          || record.status === 'running')
      if (!keep) orchestratorScopes.release(sessionId)
    }).catch(() => {
      if (orchestratorScopes.get(sessionId) === scope) orchestratorScopes.release(sessionId)
    })
    return undefined
  }, { global: true })
  ctx.effect(() => () => {
    for (const scope of orchestratorScopes.list()) orchestratorScopes.release(scope.sessionId)
  }, 'superagent: orchestrator scopes')
}
