import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openRealHost } from './helpers/host.mjs'

const CJK = /[\u3400-\u9fff]/

const ZH_LOCALE_PATCH = `- insert:
    - id: locale
      name: '@deepseek-ai/dsh-client-locale'
      config:
        preference: zh
`

function descriptions(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) descriptions(item, out)
    return out
  }
  if (value === null || typeof value !== 'object') return out
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description' && typeof child === 'string') out.push(child)
    else descriptions(child, out)
  }
  return out
}

function superagentTools(ctx) {
  return ctx.tools.getAll().filter(tool => tool.name.startsWith('superagent_'))
}

test('Host tool, skill and command descriptions follow a stored Chinese locale', async () => {
  const host = await openRealHost({ bundle: true, extraPatch: ZH_LOCALE_PATCH })
  try {
    const tools = superagentTools(host.ctx)
    assert.equal(tools.length, 19, 'the plugin registers the existing tools plus superagent_git, superagent_repository, superagent_contract_tag, superagent_hygiene and superagent_retro')
    for (const tool of tools) {
      assert.match(tool.description, CJK, `${tool.name} description is Chinese`)
      const parameters = descriptions(tool.parameters)
      for (const description of parameters) {
        assert.match(description, CJK, `${tool.name} parameter description is Chinese: ${description}`)
      }
    }
    const workspace = tools.find(tool => tool.name === 'superagent_workspace')
    assert.equal(workspace.name, 'superagent_workspace')
    assert.deepEqual(workspace.parameters.properties.action.enum, [
      'list', 'inspect', 'detect', 'create', 'import', 'enter', 'release', 'add-repositories',
      'migrate', 'archive-feature', 'unarchive-feature', 'run-requirement',
      'get-verify-config', 'set-verify-config', 'set-delivery-summary',
    ], 'the action enum lists every Host operation')
    assert.deepEqual(
      workspace.parameters.properties.timing.enum,
      ['each', 'closeout'],
      'the timing parameter exposes the two verification timings',
    )
    assert.match(workspace.parameters.properties.reason.description, CJK, 'the verify-config reason description is Chinese')
    assert.match(workspace.parameters.properties.repos.description, CJK, 'the verify-config repos description is Chinese')
    assert.match(workspace.parameters.properties.summary.description, CJK,
      'the delivery-summary summary description is Chinese')
    assert.match(workspace.parameters.properties.summary.description, /交付/u,
      'the delivery-summary summary description names the delivery')
    assert.match(workspace.description, /set-delivery-summary/u,
      'the Chinese tool description documents the delivery-summary entry')
    assert.deepEqual(
      workspace.parameters.properties.binding.enum,
      ['reuse', 'new'],
      'the binding parameter carries the reuse / new Domain Lead choice',
    )

    const notify = tools.find(tool => tool.name === 'superagent_notify')
    assert.equal(notify.name, 'superagent_notify')
    assert.deepEqual(
      notify.parameters.properties.action.enum,
      ['on', 'off', 'status'],
      'the notify action enum lists the three subscription operations',
    )
    assert.deepEqual(
      notify.parameters.properties.by.enum,
      ['human', 'agent'],
      'the notify source enum lets the Host refuse an agent subscription',
    )

    const status = tools.find(tool => tool.name === 'superagent_status')
    assert.ok(status, 'the status tool is registered')
    assert.match(status.description, /verify/, 'the Chinese status description names the verify visibility')
    assert.match(status.description, /未配置/, 'the Chinese status description carries the unconfigured copy')
    assert.match(status.description, /retro/, 'the Chinese status description names the retro read model')
    assert.match(status.description, /doneSince/, 'the Chinese status description names the due count')
    assert.match(status.description, /\/workspace-retro/, 'the Chinese status description carries the retro hint wording')

    const hygiene = tools.find(tool => tool.name === 'superagent_hygiene')
    assert.ok(hygiene, 'the hygiene tool is registered')
    assert.match(hygiene.description, /retro/, 'the Chinese hygiene description names the retro read model')
    assert.match(hygiene.description, /doneSince/, 'the Chinese hygiene description names the due count')

    const review = tools.find(tool => tool.name === 'superagent_review')
    assert.ok(review, 'the review tool is registered')
    assert.match(review.description, /retro/, 'the Chinese review description names the retro hint')
    assert.match(review.description, /\/workspace-retro/, 'the Chinese review description carries the retro hint wording')

    const retro = tools.find(tool => tool.name === 'superagent_retro')
    assert.ok(retro, 'the retro tool is registered')
    assert.deepEqual(retro.parameters.properties.action.enum, ['read', 'record', 'finish'])
    assert.deepEqual(retro.parameters.properties.status.enum, ['open', 'accepted', 'rejected'])
    assert.match(retro.description, /领域主责/, 'the Chinese retro description names the Domain Lead')
    assert.match(retro.description, /fingerprint/, 'the Chinese retro description names the dedupe fingerprint')
    assert.match(retro.description, /duplicate/, 'the Chinese retro description names the duplicate outcome')
    assert.match(retro.description, /re-raised/, 'the Chinese retro description names the re-raise outcome')
    assert.match(retro.parameters.properties.fingerprint.description, /去重键/, 'the fingerprint description is Chinese')
    assert.match(retro.parameters.properties.instances.description, /实例/, 'the instances description is Chinese')

    const task = tools.find(tool => tool.name === 'superagent_task')
    assert.equal(task.name, 'superagent_task')
    assert.ok(task.parameters.properties.action.enum.includes('cancel'),
      'the task action enum exposes the single-ticket cancel')
    assert.ok(task.parameters.properties.action.enum.includes('retry'),
      'the task action enum exposes the failed-ticket retry')
    assert.equal(typeof task.parameters.properties.reason?.description, 'string')
    assert.match(task.parameters.properties.reason.description, CJK)
    assert.match(task.description, /验证分层/, 'the Chinese task description carries the verification layers')
    assert.match(task.description, /Worker 只跑与改动相关的测试和 build\/typecheck/)
    assert.match(task.description, /Host 按 verify 配置在集成后跑全量验证/)
    assert.match(task.description, /closeout/)
    assert.match(task.parameters.properties.evidence.description, /验证分层/, 'the Chinese evidence description carries the verification layers')
    assert.match(task.parameters.properties.evidence.description, /不要重复跑该仓库的全量验证/)
    assert.match(task.parameters.properties.evidence.description, /verify\.timing 为 closeout 时/)
    assert.ok(task.parameters.properties.action.enum.includes('request_human_decision'),
      'the Chinese task action enum exposes the DL human escalation')
    for (const field of ['decide', 'whyNow', 'recommendation', 'howToReply']) {
      assert.match(task.parameters.properties[field].description, CJK,
        `the Chinese ${field} description is Chinese`)
    }
    assert.match(task.parameters.properties.decide.description, /要你决定什么/)
    assert.match(task.parameters.properties.howToReply.description, /你可以怎么回/)
    assert.match(task.description, /request_human_decision/, 'the Chinese task description names the escalation')
    assert.match(task.description, /不改变票的执行状态/, 'the Chinese description promises no execution-state change')
    assert.match(task.description, /Worker 报 needs-decision/, 'the Chinese description says a Worker report alone does not notify')
    for (const field of ['topic', 'detail']) {
      assert.match(task.parameters.properties[field].description, CJK,
        `the Chinese ${field} description is Chinese`)
    }
    assert.match(task.parameters.properties.topic.description, /会话提问/)
    assert.match(task.parameters.properties.title.description, /卡片标题/)
    assert.match(task.parameters.properties.title.description, /直接写出要人决定的问题/)
    assert.equal(task.parameters.properties.options.type, 'array')
    assert.match(task.parameters.properties.options.description, /2–3 个/)
    assert.match(task.parameters.properties.options.description, /具体选项/)
    assert.match(task.parameters.properties.options.description, /四行|四个文本行/)
    assert.match(task.parameters.properties.recommendedOptionId.description, /推荐项/)
    assert.match(task.parameters.properties.howToReply.description, /仍然必填/)
    assert.match(task.description, /会话里拍板/, 'the Chinese description covers conversation decisions')
    assert.match(task.description, /只在对话里说一遍不会发飞书/,
      'the Chinese description says prose alone never reaches Feishu')

    const repair = tools.find(tool => tool.name === 'superagent_repair')
    assert.equal(repair.name, 'superagent_repair')
    assert.equal(
      Object.keys(repair.parameters.properties ?? {}).length,
      5,
      'the repair tool description entries match its action, settle parameters',
    )
    assert.deepEqual(repair.parameters.properties.action.enum, ['read', 'settle'])
    assert.deepEqual(repair.parameters.properties.status.enum, ['accepted', 'rejected', 'stale'])

    const portfolio = tools.find(tool => tool.name === 'superagent_portfolio')
    assert.ok(portfolio, 'the portfolio tool is registered')
    assert.deepEqual(
      portfolio.parameters.properties.owner.enum,
      ['human', 'domain-lead'],
      'need_you exposes the optional owner filter with the two owner values',
    )
    assert.match(portfolio.parameters.properties.owner.description, CJK, 'the owner filter description is Chinese')
    assert.match(portfolio.description, /owner/, 'the Chinese tool description names the owner filter')
    for (const field of ['humanTitle', 'humanDecide', 'humanWhyNow', 'humanRecommendation', 'humanHowToReply', 'options', 'recommendedOptionId']) {
      assert.match(portfolio.parameters.properties[field].description, CJK,
        `the Chinese ${field} description is Chinese`)
    }
    assert.match(portfolio.parameters.properties.humanTitle.description, /标题/, 'the title parameter is described as a heading')
    assert.match(portfolio.parameters.properties.humanTitle.description, /要人决定的问题/,
      'the title parameter is described as the direct question the person must decide')
    assert.match(portfolio.parameters.properties.humanTitle.description, /决策卡标题/,
      'the title parameter is described as the decision card title')
    assert.match(portfolio.parameters.properties.humanHowToReply.description, /你可以怎么回/,
      'the fourth line is described in the same words as the message')
    assert.deepEqual(portfolio.parameters.properties.options.items.properties.role.enum, ['act', 'decline', 'hold'],
      'the Chinese options schema reuses the three callback roles')
    assert.deepEqual([...portfolio.parameters.properties.options.items.required].sort(), ['id', 'label', 'role'],
      'a structured option requires a stable id, a short label and a role')
    assert.match(portfolio.parameters.properties.options.description, /2–3 个具体选项/,
      'the options parameter asks for 2–3 concrete choices')
    assert.match(portfolio.parameters.properties.recommendedOptionId.description, /推荐项/,
      'the recommendation parameter names the recommended option')
    for (const text of ['humanTitle', '四行', 'routine 请求永远不通知', '绝不等于批准', 'options', 'recommendedOptionId',
      '直接写要人决定的问题', '决策卡标题', '2–3 个具体选项', '旧四行契约', '只读卡降级', 'routine 请求永远不通知，也不带选项']) {
      assert.ok(portfolio.description.includes(text), `the Chinese tool description carries ${text}`)
    }

    const skills = (await host.ctx.skills.list()).filter(skill => skill.name.startsWith('workspace-'))
    assert.equal(skills.length, 8)
    for (const skill of skills) {
      assert.match(skill.description, CJK, `${skill.name} description is Chinese`)
    }
    const retroSkill = skills.find(skill => skill.name === 'workspace-retro')
    assert.ok(retroSkill, 'the workspace-retro skill is registered')
    assert.equal(retroSkill.invocation.modelInvocable, false, 'the model cannot invoke workspace-retro')
    assert.equal(retroSkill.invocation.userInvocable, true, 'the human can invoke /workspace-retro')
    assert.match(skills.find(skill => skill.name === 'workspace-retro').description, /retro/i)

    const toTickets = await host.ctx.skills.get('workspace-to-tickets')
    assert.ok(toTickets, 'the workspace-to-tickets skill is registered')
    assert.match(toTickets.content, /## 验收/u, 'the ticket template requires the ## 验收 heading')
    assert.match(toTickets.content, /Acceptance must use the\s+`## 验收` second-level heading/u,
      'the skill copy says acceptance must use the ## 验收 second-level heading')

    const command = host.ctx.commands.find(undefined, 'superagent-workspace')
    assert.ok(command)
    assert.match(command.description, CJK)
    assert.match(command.description, /通知订阅/u, 'the command description names the notify actions')
    assert.match(command.description, /勿扰时段/u, 'the command description names the global quiet-hours setting')
    assert.match(command.description, /绑定/u, 'the command description names the controller Feishu binding actions')
    assert.match(command.description, /解绑/u, 'the command description names unbinding the controller Feishu chat')
    assert.match(command.description, /总控/u, 'the command description names the controller role')

    const authorityCommand = host.ctx.commands.find(undefined, 'superagent-authority')
    assert.ok(authorityCommand, 'the human-only authority command is registered')
    assert.match(authorityCommand.description, CJK)
    assert.match(authorityCommand.description, /mode/u, 'the description names the union grant mode')
    assert.match(authorityCommand.description, /union/u)
    assert.match(authorityCommand.description, /scope/u, 'the description names the scoped revoke')

    const labels = await import(pathToFileURL(join(host.workspace, 'lib', 'subagent-labels.js')).href)
    assert.equal(labels.orchestratorActivationLabel(host.ctx, 'demo'), '编排者 · demo')
    assert.equal(labels.workerActivationLabel(host.ctx, 'demo/01'), 'Worker · demo/01')
  } finally {
    await host.close()
  }
})

test('Host descriptions stay English without a stored Chinese locale', async () => {
  const host = await openRealHost({ bundle: true })
  try {
    const workspace = host.ctx.tools.get('superagent_workspace')
    assert.match(workspace.description, /^Recognize, create, import/)
    const status = host.ctx.tools.get('superagent_status')
    assert.match(status.description, /verify/, 'the English status description names the verify visibility')
    assert.match(status.description, /unconfigured/, 'the English status description carries the unconfigured copy')
    assert.match(status.description, /retro/, 'the English status description names the retro read model')
    assert.match(status.description, /doneSince/, 'the English status description names the due count')

    const hygiene = host.ctx.tools.get('superagent_hygiene')
    assert.ok(hygiene, 'the hygiene tool is registered')
    assert.match(hygiene.description, /retro/, 'the English hygiene description names the retro read model')
    assert.match(hygiene.description, /doneSince/, 'the English hygiene description names the due count')

    const review = host.ctx.tools.get('superagent_review')
    assert.ok(review, 'the review tool is registered')
    assert.match(review.description, /retro/, 'the English review description names the retro hint')
    assert.match(review.description, /\/workspace-retro/, 'the English review description carries the retro hint wording')
    const retro = host.ctx.tools.get('superagent_retro')
    assert.ok(retro, 'the retro tool is registered')
    assert.match(retro.description, /Domain Lead/, 'the English retro description names the Domain Lead')
    assert.match(retro.description, /fingerprint/, 'the English retro description names the dedupe fingerprint')
    assert.equal(CJK.test(retro.description), false, 'the retro tool description stays English')
    assert.equal(descriptions(retro.parameters).some(description => CJK.test(description)), false,
      'the retro parameter descriptions stay English')
    const task = host.ctx.tools.get('superagent_task')
    assert.ok(task.parameters.properties.action.enum.includes('cancel'))
    assert.ok(task.parameters.properties.action.enum.includes('retry'),
      'the task action enum exposes the failed-ticket retry in the default locale')
    assert.match(task.parameters.properties.reason.description, /drop the Task/u)
    assert.match(task.description, /Verification layers/, 'the English task description carries the verification layers')
    assert.match(task.description, /Worker runs only the tests relevant to its change plus build\/typecheck/)
    assert.match(task.description, /Host runs full verification per verify config after integration/)
    assert.match(task.description, /closeout/)
    assert.match(task.parameters.properties.evidence.description, /Verification layers/, 'the English evidence description carries the verification layers')
    assert.match(task.parameters.properties.evidence.description, /do not repeat that repository's full verification/)
    assert.match(task.parameters.properties.evidence.description, /closeout/)
    assert.ok(task.parameters.properties.action.enum.includes('request_human_decision'),
      'the English task action enum exposes the DL human escalation')
    for (const field of ['decide', 'whyNow', 'recommendation', 'howToReply']) {
      assert.equal(CJK.test(task.parameters.properties[field].description), false,
        `the English ${field} description stays English`)
    }
    assert.match(task.description, /request_human_decision/)
    assert.match(task.description, /exactly four lines/)
    assert.match(task.description, /not a Worker reporting needs-decision/u)
    assert.equal(CJK.test(task.parameters.properties.topic.description), false)
    assert.equal(CJK.test(task.parameters.properties.detail.description), false)
    assert.match(task.parameters.properties.title.description, /card title of a request_human_decision/u)
    assert.match(task.parameters.properties.title.description, /directly states the question/u)
    assert.equal(task.parameters.properties.options.type, 'array')
    assert.match(task.parameters.properties.options.description, /2-3 concrete options/u)
    assert.match(task.parameters.properties.options.description, /four lines stay mandatory/u)
    assert.match(task.parameters.properties.recommendedOptionId.description, /recommended/u)
    assert.equal(CJK.test(task.parameters.properties.options.description), false)
    assert.equal(CJK.test(task.parameters.properties.recommendedOptionId.description), false)
    assert.equal(descriptions(task.parameters.properties.options).some(description => CJK.test(description)), false,
      'the English nested option parameter descriptions stay English')
    assert.match(task.description, /four lines stay mandatory with or without options/u,
      'the English description keeps the four lines mandatory when options are given')
    assert.match(task.description, /omitting options and the recommendation keeps the old call valid/u,
      'the English description keeps legacy calls without options valid')
    assert.match(task.description, /question that needs a person.s call in the session/u,
      'the English description covers conversation decisions')
    assert.match(task.description, /prose alone only reaches the session and never Feishu/,
      'the English description says prose alone never reaches Feishu')
    const notify = host.ctx.tools.get('superagent_notify')
    assert.match(notify.description, /^Manage Superagent progress-notification subscriptions/)
    assert.equal(descriptions(notify.parameters).some(description => CJK.test(description)), false)
    assert.equal(descriptions(workspace.parameters).some(description => CJK.test(description)), false)
    assert.match(workspace.parameters.properties.binding.description, /reuse.*new/i)
    const skill = (await host.ctx.skills.list()).find(entry => entry.name === 'workspace-init')
    assert.match(skill.description, /^Initialize a Superagent Workbench Workspace/)
    const portfolio = host.ctx.tools.get('superagent_portfolio')
    assert.deepEqual(portfolio.parameters.properties.owner.enum, ['human', 'domain-lead'])
    assert.match(portfolio.parameters.properties.owner.description, /human/i)
    assert.match(portfolio.parameters.properties.owner.description, /domain-lead/i)
    assert.equal(CJK.test(portfolio.parameters.properties.owner.description), false, 'the owner description stays English')
    assert.match(portfolio.description, /owner/i)
    for (const field of ['humanTitle', 'humanDecide', 'humanWhyNow', 'humanRecommendation', 'humanHowToReply', 'options', 'recommendedOptionId']) {
      assert.equal(CJK.test(portfolio.parameters.properties[field].description), false,
        `the English ${field} description stays English`)
    }
    assert.match(portfolio.parameters.properties.humanDecide.description, /what the person must decide/i)
    assert.match(portfolio.parameters.properties.humanTitle.description, /directly as the question the person must decide/i,
      'the English title parameter is the direct question the person must decide')
    assert.match(portfolio.parameters.properties.humanTitle.description, /decision card title/i,
      'the English title parameter is the decision card title')
    assert.deepEqual(portfolio.parameters.properties.options.items.properties.role.enum, ['act', 'decline', 'hold'],
      'the English options schema reuses the three callback roles')
    assert.deepEqual([...portfolio.parameters.properties.options.items.required].sort(), ['id', 'label', 'role'],
      'a structured option requires a stable id, a short label and a role')
    assert.match(portfolio.parameters.properties.options.description, /2–3 concrete options/i)
    assert.match(portfolio.parameters.properties.recommendedOptionId.description, /recommended option/i)
    for (const text of ['humanTitle', 'four lines', 'routine request never notifies', 'never an approval', 'options',
      'recommendedOptionId', 'direct question the person must decide', 'decision card title', '2–3 concrete options',
      'legacy four-line contract', 'read-only card without choices', 'never carries options']) {
      assert.ok(portfolio.description.includes(text), `the English tool description carries ${text}`)
    }

    const workspaceCommand = host.ctx.commands.find(undefined, 'superagent-workspace')
    assert.ok(workspaceCommand)
    assert.match(workspaceCommand.description, /notification/i, 'the command description names the notify actions')
    assert.match(workspaceCommand.description, /quiet-hours/i, 'the command description names the global quiet-hours setting')
    assert.match(workspaceCommand.description, /bind/i, 'the command description names the controller Feishu binding actions')
    assert.match(workspaceCommand.description, /unbind/i, 'the command description names unbinding the controller Feishu chat')
    assert.match(workspaceCommand.description, /Controller/i, 'the command description names the controller role')
    const authorityCommand = host.ctx.commands.find(undefined, 'superagent-authority')
    assert.ok(authorityCommand, 'the human-only authority command is registered')
    assert.match(authorityCommand.description, /mode/u, 'the description names the union grant mode')
    assert.match(authorityCommand.description, /union/u)
    assert.match(authorityCommand.description, /scope/u, 'the description names the scoped revoke')
    assert.equal(CJK.test(authorityCommand.description), false, 'the authority command description stays English')

    const labels = await import(pathToFileURL(join(host.workspace, 'lib', 'subagent-labels.js')).href)
    assert.equal(labels.orchestratorActivationLabel(host.ctx, 'demo'), 'Orchestrator · demo')
    assert.equal(labels.workerActivationLabel(host.ctx, 'demo/01'), 'Worker · demo/01')
  } finally {
    await host.close()
  }
})
