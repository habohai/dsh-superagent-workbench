import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTranslator, en, zh } from '../src/client/messages.js'

test('the duplicate Workspace title error is localized in zh and en and asks for a rename', () => {
  assert.ok('error.host.workspace-title-duplicate' in en)
  assert.ok('error.host.workspace-title-duplicate' in zh)
  const hostMessage = 'Workspace titles must be unique: "Same" is already used by /tmp/a. Rename this Workspace and try again.'
  const enText = createTranslator(en)('error.host.workspace-title-duplicate', { message: hostMessage })
  assert.equal(enText, hostMessage)
  const zhText = createTranslator(zh)('error.host.workspace-title-duplicate', { message: hostMessage })
  assert.match(zhText, /标题/)
  assert.match(zhText, /唯一/)
  assert.match(zhText, /改名/)
  assert.doesNotMatch(zhText, /Workspace titles must be unique/)
})

test('the panel title field explains the uniqueness rule in both languages', () => {
  assert.ok('workspace.titleHint' in en)
  assert.ok('workspace.titleHint' in zh)
  assert.match(en['workspace.titleHint'], /unique/i)
  assert.match(en['workspace.titleHint'], /rename/i)
  assert.match(zh['workspace.titleHint'], /唯一/)
  assert.match(zh['workspace.titleHint'], /改名/)
})

test('the repository type groups, hints, and empty marker are localized in zh and en', () => {
  for (const kind of ['dev', 'contract', 'reference'] as const) {
    assert.ok(en[`environment.group.${kind}`], `en has the environment.group.${kind} label`)
    assert.ok(zh[`environment.group.${kind}`], `zh has the environment.group.${kind} label`)
    assert.notEqual(en[`environment.group.${kind}`], kind, 'en does not show the raw type')
    assert.notEqual(zh[`environment.group.${kind}`], kind, 'zh does not show the raw type')
    assert.ok(en[`repository.group.${kind}Hint`], `en has a hint for ${kind}`)
    assert.ok(zh[`repository.group.${kind}Hint`], `zh has a hint for ${kind}`)
  }
  assert.equal(zh['repository.group.empty'], '（无）')
  assert.equal(en['repository.group.empty'], '(none)')
  assert.match(zh['repository.group.devHint'], /Worker/)
  assert.match(en['repository.group.devHint'], /Worker/)
  assert.match(zh['repository.group.contractHint'], /契约 tag/)
  assert.match(en['repository.group.contractHint'], /contract tag/)
  assert.match(zh['repository.group.referenceHint'], /只读/)
  assert.match(en['repository.group.referenceHint'], /read-only/i)
})

test('the single-entry Workspace area presents all four shapes and the reuse / new choice in zh and en', () => {
  const keys = [
    'workspace.entryTitle',
    'workspace.entryHint',
    'workspace.detect',
    'workspace.detecting',
    'workspace.shape.empty',
    'workspace.shape.v2',
    'workspace.shape.v1',
    'workspace.shape.other',
    'workspace.reuse',
    'workspace.bindingTitle',
    'workspace.bindingHint',
    'workspace.bindingReuse',
    'workspace.bindingNew',
    'workspace.bindingReusing',
    'workspace.bindingCreating',
    'workspace.migrateTargetLabel',
    'workspace.migrateTargetHint',
    'workspace.migratePreview',
    'workspace.migratePreviewing',
    'workspace.migrateTitle',
    'workspace.migrateWorkspace',
    'workspace.migrateTargetExists',
    'workspace.migrateTargetExistsSubmit',
    'workspace.migrateNote',
    'workspace.migrateRows',
    'workspace.migrateNoRows',
    'workspace.migrateType',
    'workspace.migrateSource',
    'workspace.migrateBranch',
    'workspace.migrateSlot',
    'workspace.migrateWarnings',
    'workspace.migrateApply',
    'workspace.migrateApplying',
    'workspace.migrateProgress',
    'workspace.migrateStale',
    'workspace.migrateRepreview',
    'workspace.migrateApplied',
    'workspace.migrateLeadCreated',
    'workspace.migrateLeadReused',
    'workspace.migrateLeadRebound',
    'workspace.migrateLeadChoice',
    'workspace.migrateFailed',
    'error.migrationTargetRequired',
    'error.unexpectedMigrateApply',
    'error.unexpectedDetect',
    'error.unexpectedMigrate',
  ]
  const enMessages = en as Record<string, string>
  const zhMessages = zh as Record<string, string>
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(enMessages[key], '', `en ${key} is not empty`)
    assert.notEqual(zhMessages[key], '', `zh ${key} is not empty`)
  }
  assert.equal(zh['workspace.shape.empty'], '将新建')
  assert.match(zh['workspace.shape.v2'], /复用/)
  assert.match(zh['workspace.shape.v1'], /迁移/)
  assert.match(zh['workspace.shape.other'], /不是/)
  assert.match(zh['workspace.bindingReuse'], /复用/)
  assert.match(zh['workspace.bindingNew'], /新开/)
  assert.match(zh['workspace.migrateTargetHint'], /-v2/)
  assert.match(en['workspace.migrateTargetHint'], /-v2/)
  assert.match(zh['workspace.migrateNote'], /Host/)
  assert.match(en['workspace.migrateNote'], /Host/)
  assert.match(en['workspace.migrateNote'], /binding/)
  assert.match(en['workspace.migrateNote'], /approvalToken/)
  assert.match(zh['workspace.migrateNote'], /approvalToken/)
  assert.equal(zh['workspace.migrateApply'], '确认迁移')
  assert.match(zh['workspace.migrateApplying'], /正在迁移/)
  assert.match(en['workspace.migrateApplying'], /Applying/)
  assert.match(en['workspace.migrateStale'], /approvalToken/)
  assert.match(zh['workspace.migrateStale'], /重新预览/)
  assert.match(en['workspace.migrateRepreview'], /fresh approvalToken/)
  assert.match(zh['workspace.migrateRepreview'], /approvalToken/)
  assert.match(en['workspace.migrateFailed'], /failed/)
  assert.match(zh['workspace.migrateFailed'], /失败/)
  assert.match(zh['workspace.migrateLeadCreated'], /领域主责/)
  assert.match(en['workspace.migrateLeadCreated'], /Domain Lead/)
  assert.match(zh['workspace.migrateLeadChoice'], /人类决定/)
  assert.equal('workspace.createTitle' in en, false, 'the old create/import heading is gone')
  assert.equal('workspace.createTitle' in zh, false, 'the old create/import heading is gone')
})

test('the role-graded need-you copy is localized in zh and en', () => {
  const keys = [
    'needYou.group.open',
    'needYou.group.openAria',
    'needYou.group.noDomainLead',
    'needYou.group.noDomainLeadHint',
    'needYou.hint.review',
    'needYou.hint.blocked',
    'needYou.hint.failed',
    'needYou.hint.needsDecision',
    'needYou.hint.derived',
  ] as const
  for (const key of keys) {
    assert.ok(en[key], `en has ${key}`)
    assert.ok(zh[key], `zh has ${key}`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }
  assert.match(zh['needYou.group.open'], /打开/)
  assert.match(zh['needYou.group.open'], /领域主责/)
  assert.match(zh['needYou.group.noDomainLead'], /暂无领域主责/)
  assert.match(zh['needYou.group.noDomainLeadHint'], /Workspace 入口/)
  assert.match(zh['needYou.hint.derived'], /run 记录/)
  assert.match(zh['needYou.hint.derived'], /重跑或下一次 run/)
  assert.match(zh['needYou.hint.needsDecision'], /回答/)
  assert.match(zh['needYou.hint.needsDecision'], /pending/)
  assert.match(en['needYou.group.noDomainLead'], /No Domain Lead/)
  assert.match(en['needYou.group.openAria'], /\{workspace\}/)
  assert.match(en['needYou.hint.derived'], /run record/)
  assert.match(en['needYou.hint.derived'], /retry or the next run/)
  assert.match(en['needYou.hint.needsDecision'], /returns to pending/)
  assert.equal('needYou.action.open' in en, false, 'the old per-row Open Domain Lead copy is gone')
  assert.equal('needYou.action.open' in zh, false)
})

test('the orchestrator activity summaries exist in zh and en and never mention the output tail', () => {
  const keys = [
    'activity.summary.verifying',
    'activity.summary.merging',
    'activity.summary.preparing',
    'activity.summary.cleanup',
    'activity.summary.queue',
    'activity.summary.queueUnknown',
    'activity.summary.workers',
    'activity.summary.idle',
    'activity.summary.running',
    'activity.elapsed.seconds',
    'activity.elapsed.minutes',
    'activity.elapsed.hours',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.equal(/output tail|stdout|输出尾部/i.test(`${en[key]} ${zh[key]}`), false, `${key} never names the output tail`)
  }
  assert.match(zh['activity.summary.queue'], /第 \{position\} 位/)
  assert.match(zh['activity.summary.workers'], /\{count\} 个在跑/)
  assert.match(zh['activity.summary.idle'], /空闲/)
  assert.equal(/等待|等队列|等 Worker/.test(zh['activity.summary.idle']), false, 'idle copy has no waiting wording')
  assert.match(zh['activity.summary.verifying'], /验证中/)
  assert.match(zh['activity.summary.merging'], /合并中/)
  assert.match(zh['activity.elapsed.minutes'], /分/)
  assert.match(en['activity.summary.merging'], /Merging/i)
})

test('the run wait dock and its progress list are localized in zh and en without the old raw-log copy', () => {
  const keys = [
    'activity.dock.state.running',
    'activity.dock.state.waiting-integration',
    'activity.dock.state.waiting-review',
    'activity.dock.state.active',
    'activity.dock.what.review',
    'activity.dock.what.running',
    'activity.dock.what.integrate',
    'activity.dock.what.default',
    'activity.dock.empty',
    'activity.progress.title',
    'activity.progress.preparing',
    'activity.progress.merging',
    'activity.progress.verifying',
    'activity.progress.cleanup',
    'activity.progress.waiting',
    'activity.progress.done',
    'activity.progress.output',
    'activity.progress.position',
    'activity.progress.positionAhead',
    'activity.progress.other',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
    assert.equal(/\[queue\]|→|elapsed|fallback/i.test(`${en[key]} ${zh[key]}`), false, `${key} never shows raw log text`)
  }

  assert.equal(zh['activity.dock.headline'], '{state} · {feature} · {elapsed} — {activity} · {now}')
  assert.equal(en['activity.dock.headline'], '{state} · {feature} · {elapsed} — {activity} · {now}')
  assert.equal(zh['activity.dock.now'], '现在 {clock}')
  assert.equal(en['activity.dock.now'], 'now {clock}')
  assert.equal(zh['activity.dock.state.waiting-review'], '等待验收')
  assert.match(en['activity.dock.state.waiting-review'], /review/i)
  assert.match(zh['activity.progress.preparing'], /正在准备 \{task\} 的 \{kind\}/)
  assert.match(en['activity.progress.preparing'], /Preparing the \{kind\} for \{task\}/)
  assert.match(zh['activity.progress.verifying'], /正在验证 \{detail\}/)
  assert.match(zh['activity.progress.output'], /验证输出：\{output\}/)
  assert.match(en['activity.progress.output'], /Verification output: \{output\}/)
  assert.match(zh['activity.progress.positionAhead'], /\{position\}/)
  assert.match(zh['activity.progress.positionAhead'], /\{ahead\}/)
  assert.equal(/fallback|等待进度（/i.test(`${en['activity.progress.title']} ${zh['activity.progress.title']}`), false)

  assert.equal('activity.progress.fallback' in en, false, 'the internal fallback explanation is gone')
  assert.equal('activity.progress.fallback' in zh, false)
  assert.equal('activity.dock.more' in en, false, 'the earlier-progress fold copy is gone')
  assert.equal('activity.dock.more' in zh, false)
  assert.equal('activity.dock.history' in en, false)
})

test('the notification panel is localized in zh and en for the collapsed Workspace row and the expanded switches', () => {
  const keys = [
    'notify.title',
    'notify.hint',
    'notify.on',
    'notify.off',
    'notify.workspace.label',
    'notify.workspace.toggleAria',
    'notify.count',
    'notify.expandAria',
    'notify.collapseAria',
    'notify.toggleAria',
    'notify.saving',
    'notify.loading',
    'notify.empty',
    'notify.target',
    'notify.thread',
    'notify.readError',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
  }
  for (const key of ['notify.hint', 'notify.workspace.label', 'notify.expandAria', 'notify.collapseAria'] as const) {
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }

  // The collapsed row counts the on feature switches / all features.
  assert.equal(
    createTranslator(zh)('notify.count', { enabled: 1, total: 2 }),
    '已开 1 / 2 个 feature',
  )
  assert.equal(
    createTranslator(en)('notify.count', { enabled: 1, total: 2 }),
    '1 / 2 features on',
  )
  assert.match(zh['notify.hint'], /总开关/)
  assert.match(zh['notify.hint'], /默认关/)
  assert.match(zh['notify.hint'], /AND/)
  assert.match(en['notify.hint'], /Collapsed by Workspace/i)
  assert.match(en['notify.hint'], /master switch/i)
  assert.match(en['notify.hint'], /defaults off/i)
  assert.match(zh['notify.workspace.label'], /总开关/)
  assert.match(zh['notify.workspace.toggleAria'], /\{workspace\}/)
  assert.match(en['notify.workspace.toggleAria'], /\{workspace\}/)
  assert.match(zh['notify.expandAria'], /\{workspace\}/)
  assert.match(zh['notify.collapseAria'], /\{workspace\}/)
  assert.match(en['notify.expandAria'], /\{workspace\}/)
  assert.match(en['notify.collapseAria'], /\{workspace\}/)
  assert.match(zh['notify.toggleAria'], /\{feature\}/)
  assert.match(en['notify.toggleAria'], /\{feature\}/)
  assert.equal(zh['notify.target'], '目标会话：{target}')
  assert.equal(en['notify.target'], 'Target conversation: {target}')

  // The old per-feature state badge and label keys are gone: a feature row is
  // just the feature name and its switch.
  assert.equal('notify.state.on' in en, false)
  assert.equal('notify.state.on' in zh, false)
  assert.equal('notify.state.off' in en, false)
  assert.equal('notify.state.off' in zh, false)
  assert.equal('notify.label' in en, false)
  assert.equal('notify.label' in zh, false)
})


test('the cannot-archive group and Go handle copy is localized in zh and en', () => {
  const keys = [
    'featureArchive.pending.title',
    'featureArchive.pending.action',
    'featureArchive.pending.actionAria',
    'featureArchive.pending.noVerdict',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }
  assert.equal(zh['featureArchive.pending.title'], '还不能归档 ({count})')
  assert.equal(en['featureArchive.pending.title'], 'Cannot archive yet ({count})')
  assert.equal(zh['featureArchive.pending.action'], '去处理')
  assert.equal(en['featureArchive.pending.action'], 'Go handle')
  assert.match(zh['featureArchive.pending.actionAria'], /\{feature\}/)
  assert.match(en['featureArchive.pending.actionAria'], /\{feature\}/)
  assert.equal(
    createTranslator(zh)('featureArchive.pending.title', { count: 8 }),
    '还不能归档 (8)',
  )
  assert.equal(
    createTranslator(en)('featureArchive.pending.title', { count: 8 }),
    'Cannot archive yet (8)',
  )
  assert.match(zh['featureArchive.pending.noVerdict'], /可调度性判定/)
  assert.match(en['featureArchive.pending.noVerdict'], /schedulability verdict/)
  assert.match(zh['schedulability.unreviewed.hint'], /整体评审/)
  assert.match(en['schedulability.unreviewed.hint'], /overall review/)
})

test('the controller Feishu channel binding entry and all of its states are localized in zh and en', () => {
  const keys = [
    'feishuBinding.title',
    'feishuBinding.hint',
    'feishuBinding.loading',
    'feishuBinding.readError',
    'feishuBinding.writeError',
    'feishuBinding.reload',
    'feishuBinding.reloading',
    'feishuBinding.current',
    'feishuBinding.boundChat',
    'feishuBinding.boundProfile',
    'feishuBinding.boundAt',
    'feishuBinding.source.initial',
    'feishuBinding.source.manual',
    'feishuBinding.unbound',
    'feishuBinding.state.unset',
    'feishuBinding.state.unbound',
    'feishuBinding.state.unusable',
    'feishuBinding.reason',
    'feishuBinding.candidates',
    'feishuBinding.candidatesHint',
    'feishuBinding.candidateAria',
    'feishuBinding.candidatesError',
    'feishuBinding.noCandidates',
    'feishuBinding.currentMark',
    'feishuBinding.bind',
    'feishuBinding.rebind',
    'feishuBinding.unbind',
    'feishuBinding.binding',
    'feishuBinding.unbinding',
    'feishuBinding.boundNotice',
    'feishuBinding.reboundNotice',
    'feishuBinding.unboundNotice',
    'error.unexpectedControllerFeishuBindingStatus',
    'error.unexpectedControllerFeishuBindingBind',
    'error.unexpectedControllerFeishuBindingUnbind',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
  }
  for (const key of [
    'feishuBinding.title',
    'feishuBinding.hint',
    'feishuBinding.loading',
    'feishuBinding.readError',
    'feishuBinding.writeError',
    'feishuBinding.current',
    'feishuBinding.unbound',
    'feishuBinding.candidates',
    'feishuBinding.candidatesError',
    'feishuBinding.noCandidates',
    'feishuBinding.bind',
    'feishuBinding.rebind',
    'feishuBinding.unbind',
    'feishuBinding.boundNotice',
    'feishuBinding.reboundNotice',
    'feishuBinding.unboundNotice',
    'error.unexpectedControllerFeishuBindingStatus',
  ] as const) {
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }

  // The title is exactly the requested 「飞书通道」 entry, not a notification label.
  assert.equal(zh['feishuBinding.title'], '飞书通道')
  assert.equal(en['feishuBinding.title'], 'Feishu channel')
  // The three actions and the unbound state use the acceptance vocabulary.
  assert.equal(zh['feishuBinding.unbound'], '未绑定')
  assert.equal(en['feishuBinding.unbound'], 'Not bound')
  assert.equal(zh['feishuBinding.bind'], '绑定')
  assert.equal(zh['feishuBinding.rebind'], '重新绑定')
  assert.equal(zh['feishuBinding.unbind'], '解绑')
  assert.equal(en['feishuBinding.bind'], 'Bind')
  assert.equal(en['feishuBinding.rebind'], 'Rebind')
  assert.equal(en['feishuBinding.unbind'], 'Unbind')

  // Read / writer failure copy is readable in both languages.
  assert.match(zh['feishuBinding.readError'], /读取飞书通道绑定失败/)
  assert.match(en['feishuBinding.readError'], /Could not read the Feishu channel binding/)
  assert.match(zh['feishuBinding.writeError'], /修改飞书通道绑定失败/)
  assert.match(en['feishuBinding.writeError'], /Could not change the Feishu channel binding/)
  assert.match(zh['feishuBinding.candidatesError'], /专用机器人私聊候选失败/)
  assert.match(en['feishuBinding.candidatesError'], /dedicated bot p2p chats/)
  assert.match(zh['feishuBinding.noCandidates'], /私聊候选/)
  assert.match(en['feishuBinding.noCandidates'], /No dedicated-bot p2p chat/)

  // Every message that embeds a Host value carries the matching placeholder.
  for (const key of [
    'feishuBinding.readError',
    'feishuBinding.writeError',
    'feishuBinding.candidatesError',
    'feishuBinding.reason',
  ] as const) {
    assert.match(en[key], /\{message\}/, `en ${key} embeds the Host message`)
    assert.match(zh[key], /\{message\}/, `zh ${key} embeds the Host message`)
  }
  assert.match(en['feishuBinding.boundChat'], /\{chatId\}/)
  assert.match(zh['feishuBinding.boundChat'], /\{chatId\}/)
  assert.match(en['feishuBinding.boundProfile'], /\{profile\}/)
  assert.match(zh['feishuBinding.boundProfile'], /\{profile\}/)
  assert.match(en['feishuBinding.boundAt'], /\{at\}/)
  assert.match(en['feishuBinding.boundAt'], /\{source\}/)
  assert.match(zh['feishuBinding.boundAt'], /\{at\}/)
  assert.match(zh['feishuBinding.boundAt'], /\{source\}/)
  assert.match(en['feishuBinding.candidateAria'], /\{chatId\}/)
  assert.match(zh['feishuBinding.candidateAria'], /\{chatId\}/)

  assert.equal(
    createTranslator(zh)('feishuBinding.readError', { message: 'Host 说明' }),
    '读取飞书通道绑定失败：Host 说明',
  )
  assert.equal(
    createTranslator(en)('feishuBinding.writeError', { message: 'Host reason' }),
    'Could not change the Feishu channel binding: Host reason',
  )
})

test('the Superagent Settings page, its three groups, and its loading / unavailable / error states are localized in zh and en', () => {
  const keys = [
    'settings.title',
    'settings.hint',
    'settings.loading',
    'settings.reload',
    'settings.unavailable',
    'settings.loadError',
    'settings.refreshError',
    'settings.refreshUnavailable',
    'settings.httpError',
    'settings.invalidResponse',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }
  assert.equal(zh['settings.title'], 'Superagent 设置')
  assert.equal(en['settings.title'], 'Superagent settings')
  assert.match(zh['settings.hint'], /插件级设置/)
  assert.match(zh['settings.hint'], /Workspace/)
  assert.match(en['settings.hint'], /Plugin-level settings/i)
  assert.match(en['settings.hint'], /Workspace/)
  assert.match(zh['settings.loading'], /正在加载/)
  assert.match(en['settings.loading'], /Loading/)
  assert.match(zh['settings.unavailable'], /无法提供|不可用/)
  assert.match(en['settings.unavailable'], /unavailable/i)
  assert.match(zh['settings.unavailable'], /owner|设置路由/)
  assert.match(en['settings.unavailable'], /owner settings route|settings route/)
  for (const key of ['settings.loadError', 'settings.refreshError'] as const) {
    assert.match(en[key], /\{message\}/, `en ${key} embeds the Host message`)
    assert.match(zh[key], /\{message\}/, `zh ${key} embeds the Host message`)
  }
  assert.match(en['settings.httpError'], /\{status\}/)
  assert.match(zh['settings.httpError'], /\{status\}/)
  assert.match(zh['settings.invalidResponse'], /无法识别/)
  assert.match(en['settings.invalidResponse'], /unexpected response/i)
})

test('the Settings Feishu channel group keeps bind / rebind / unbind, candidates, no-controller, and write-failure copy in zh and en', () => {
  const keys = [
    'settings.feishu.title',
    'settings.feishu.hint',
    'settings.feishu.reload',
    'settings.feishu.reloading',
    'settings.feishu.current',
    'settings.feishu.boundChat',
    'settings.feishu.boundProfile',
    'settings.feishu.boundAt',
    'settings.feishu.source.initial',
    'settings.feishu.source.manual',
    'settings.feishu.unbound',
    'settings.feishu.state.unset',
    'settings.feishu.state.unbound',
    'settings.feishu.state.unusable',
    'settings.feishu.reason',
    'settings.feishu.noController',
    'settings.feishu.candidates',
    'settings.feishu.candidatesHint',
    'settings.feishu.candidateAria',
    'settings.feishu.candidatesError',
    'settings.feishu.noCandidates',
    'settings.feishu.currentMark',
    'settings.feishu.bind',
    'settings.feishu.rebind',
    'settings.feishu.unbind',
    'settings.feishu.binding',
    'settings.feishu.unbinding',
    'settings.feishu.boundNotice',
    'settings.feishu.reboundNotice',
    'settings.feishu.unboundNotice',
    'settings.feishu.writeError',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }

  assert.equal(zh['settings.feishu.title'], '飞书通道')
  assert.equal(en['settings.feishu.title'], 'Feishu channel')
  assert.equal(zh['settings.feishu.unbound'], '未绑定')
  assert.equal(en['settings.feishu.unbound'], 'Not bound')
  assert.equal(zh['settings.feishu.bind'], '绑定')
  assert.equal(zh['settings.feishu.rebind'], '重新绑定')
  assert.equal(zh['settings.feishu.unbind'], '解绑')
  assert.equal(en['settings.feishu.bind'], 'Bind')
  assert.equal(en['settings.feishu.rebind'], 'Rebind')
  assert.equal(en['settings.feishu.unbind'], 'Unbind')

  // No current controller: the reason is explicit in both languages and says binding is disabled.
  assert.match(zh['settings.feishu.noController'], /没有记录的总控/)
  assert.match(zh['settings.feishu.noController'], /禁用/)
  assert.match(zh['settings.feishu.noController'], /解绑仍然可用/)
  assert.match(en['settings.feishu.noController'], /No current Portfolio Controller/)
  assert.match(en['settings.feishu.noController'], /disabled/)
  assert.match(en['settings.feishu.noController'], /unbinding is still available/i)

  // Discovery errors and candidate absence stay readable failures, not success.
  assert.match(zh['settings.feishu.candidatesError'], /私聊候选失败/)
  assert.match(en['settings.feishu.candidatesError'], /Could not list the dedicated bot p2p chats/)
  assert.match(zh['settings.feishu.noCandidates'], /没有找到/)
  assert.match(en['settings.feishu.noCandidates'], /No dedicated-bot p2p chat was found/)
  assert.match(zh['settings.feishu.writeError'], /修改飞书通道绑定失败/)
  assert.match(en['settings.feishu.writeError'], /Could not change the Feishu channel binding/)

  // Every message that embeds a Host or user value carries the matching placeholder.
  for (const key of [
    'settings.feishu.reason',
    'settings.feishu.candidatesError',
    'settings.feishu.writeError',
  ] as const) {
    assert.match(en[key], /\{message\}/, `en ${key} embeds the message`)
    assert.match(zh[key], /\{message\}/, `zh ${key} embeds the message`)
  }
  for (const key of ['settings.feishu.boundChat', 'settings.feishu.candidateAria'] as const) {
    assert.match(en[key], /\{chatId\}/, `en ${key} carries the chat id`)
    assert.match(zh[key], /\{chatId\}/, `zh ${key} carries the chat id`)
  }
  for (const key of ['settings.feishu.boundProfile'] as const) {
    assert.match(en[key], /\{profile\}/)
    assert.match(zh[key], /\{profile\}/)
  }
  for (const key of ['settings.feishu.boundAt'] as const) {
    assert.match(en[key], /\{at\}/)
    assert.match(en[key], /\{source\}/)
    assert.match(zh[key], /\{at\}/)
    assert.match(zh[key], /\{source\}/)
  }
  assert.equal(
    createTranslator(zh)('settings.feishu.writeError', { message: '宿主说明' }),
    '修改飞书通道绑定失败：宿主说明',
  )
  assert.equal(
    createTranslator(en)('settings.feishu.writeError', { message: 'Host reason' }),
    'Could not change the Feishu channel binding: Host reason',
  )
})

test('the Settings quiet-hours group keeps enabled / start / end, validation, cross-midnight, and digestAt copy in zh and en', () => {
  const keys = [
    'settings.quietHours.title',
    'settings.quietHours.hint',
    'settings.quietHours.enabled',
    'settings.quietHours.enabledAria',
    'settings.quietHours.start',
    'settings.quietHours.startAria',
    'settings.quietHours.end',
    'settings.quietHours.endAria',
    'settings.quietHours.crossesMidnight',
    'settings.quietHours.digestAt',
    'settings.quietHours.save',
    'settings.quietHours.saving',
    'settings.quietHours.saved',
    'settings.quietHours.saveError',
    'settings.quietHours.error.startFormat',
    'settings.quietHours.error.endFormat',
    'settings.quietHours.error.same',
    'settings.quietHours.advancedNote',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }
  assert.equal(zh['settings.quietHours.title'], '勿扰时段')
  assert.equal(en['settings.quietHours.title'], 'Quiet hours')
  assert.equal(zh['settings.quietHours.save'], '保存勿扰时段')
  assert.equal(en['settings.quietHours.save'], 'Save quiet hours')
  assert.match(zh['settings.quietHours.crossesMidnight'], /\{start\}/)
  assert.match(zh['settings.quietHours.crossesMidnight'], /\{end\}/)
  assert.match(en['settings.quietHours.crossesMidnight'], /\{start\}/)
  assert.match(en['settings.quietHours.crossesMidnight'], /\{end\}/)
  assert.match(zh['settings.quietHours.crossesMidnight'], /跨零点/)
  assert.match(en['settings.quietHours.crossesMidnight'], /Crosses midnight/i)
  assert.match(zh['settings.quietHours.digestAt'], /\{time\}/)
  assert.match(en['settings.quietHours.digestAt'], /\{time\}/)
  assert.match(zh['settings.quietHours.digestAt'], /digest/)
  assert.match(en['settings.quietHours.digestAt'], /digest/)
  for (const key of ['settings.quietHours.error.startFormat', 'settings.quietHours.error.endFormat'] as const) {
    assert.match(zh[key], /HH:MM/)
    assert.match(en[key], /HH:MM/)
    assert.match(zh[key], /24 小时制/)
    assert.match(en[key], /24-hour/)
  }
  assert.match(zh['settings.quietHours.error.same'], /开始和结束不能是同一时间/)
  assert.match(zh['settings.quietHours.error.same'], /跨零点/)
  assert.match(en['settings.quietHours.error.same'], /Start and end cannot be the same time/)
  assert.match(en['settings.quietHours.error.same'], /crosses midnight/i)
  assert.match(zh['settings.quietHours.saveError'], /保存勿扰时段失败：\{message\}/)
  assert.match(en['settings.quietHours.saveError'], /\{message\}/)
  assert.match(zh['settings.quietHours.saved'], /已保存勿扰时段/)
  assert.match(en['settings.quietHours.saved'], /Quiet hours saved/)
  assert.match(zh['settings.quietHours.advancedNote'], /只读/)
  assert.match(en['settings.quietHours.advancedNote'], /read-only/i)
  assert.equal(
    createTranslator(zh)('settings.quietHours.crossesMidnight', { start: '23:30', end: '07:05' }),
    '跨零点：从 23:30 到次日 07:05 为勿扰时段。',
  )
  assert.equal(
    createTranslator(en)('settings.quietHours.crossesMidnight', { start: '23:30', end: '07:05' }),
    'Crosses midnight: quiet from 23:30 until 07:05 the next day.',
  )
  assert.equal(
    createTranslator(en)('settings.quietHours.digestAt', { time: '07:05' }),
    'Held notifications go out in one digest at the end time (07:05).',
  )
})

test('the Settings deployment parameters are described as read-only profile Config needing cordis.patch in zh and en', () => {
  const keys = [
    'settings.deployment.title',
    'settings.deployment.source',
    'settings.deployment.scopeNote',
    'settings.deployment.group.runtime',
    'settings.deployment.group.notification',
    'settings.deployment.group.verification',
    'settings.deployment.emptyString',
  ] as const
  for (const key of keys) {
    assert.ok(key in en, `en has ${key}`)
    assert.ok(key in zh, `zh has ${key}`)
    assert.notEqual(en[key], '', `en ${key} is not empty`)
    assert.notEqual(zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(en[key], zh[key], `${key} is translated rather than copied`)
  }
  assert.match(zh['settings.deployment.title'], /只读/)
  assert.match(en['settings.deployment.title'], /read-only/i)
  for (const dictionary of [en, zh]) {
    assert.match(dictionary['settings.deployment.source'], /profile Config/)
    assert.match(dictionary['settings.deployment.source'], /cordis\.patch/)
    assert.match(dictionary['settings.deployment.scopeNote'], /Workspace/)
  }
  assert.match(en['settings.deployment.source'], /profile Config/)
  assert.match(zh['settings.deployment.source'], /profile Config/)
  assert.match(en['settings.deployment.source'], /cordis\.patch/)
  assert.match(zh['settings.deployment.source'], /cordis\.patch/)
  assert.equal(zh['settings.deployment.group.runtime'], '运行')
  assert.equal(zh['settings.deployment.group.notification'], '通知')
  assert.equal(zh['settings.deployment.group.verification'], '验证')
  assert.equal(en['settings.deployment.group.runtime'], 'Runtime')
  assert.equal(en['settings.deployment.group.notification'], 'Notifications')
  assert.equal(en['settings.deployment.group.verification'], 'Verification')
  assert.equal(zh['settings.deployment.emptyString'], '（空）')
  assert.equal(en['settings.deployment.emptyString'], '(empty)')

  // The whole settings.* namespace is complete and identical in both languages.
  const enSettingsKeys = Object.keys(en).filter(key => key.startsWith('settings.')).sort()
  const zhSettingsKeys = Object.keys(zh).filter(key => key.startsWith('settings.')).sort()
  assert.ok(enSettingsKeys.length >= 60, 'the settings dictionary namespace is substantial')
  assert.deepEqual(zhSettingsKeys, enSettingsKeys, 'zh and en carry the same settings.* keys')
})
