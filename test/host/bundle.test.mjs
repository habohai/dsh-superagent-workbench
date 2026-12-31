import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'

let host

before(async () => {
  host = await openRealHost({ bundle: true })
})

after(async () => {
  await host?.close()
})

test('the official profile bundle patch loads the plugin and its validated config', async () => {
  const names = host.ctx.tools.getAll().map(entry => entry.name)
  assert.ok(names.includes('superagent_workspace'), 'bundle patch registered the Host tool')
  assert.ok(names.includes('superagent_run'), 'bundle patch registered the run orchestration tool')
  assert.ok(names.includes('superagent_review'), 'bundle patch registered the overall review tool')
  assert.equal(names.includes('superagent_probe'), false, 'the T01 probe tool is gone')

  const batch = await host.ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'bundle-workspace-call',
      name: 'superagent_workspace',
      arguments: JSON.stringify({ action: 'list' }),
    }],
    signal: new AbortController().signal,
  })
  const text = batch.results[0].result.content.map(block => block.text ?? '').join('')
  assert.equal(batch.results[0].result.isError, false)
  assert.match(text, /Workspace/i)

  const skills = await host.ctx.skills.list()
  assert.equal(skills.some(skill => skill.name === 'superagent-probe'), false)
  const packagedSkillNames = [
    'workspace-init',
    'workspace-dispatch',
    'workspace-grill-with-docs',
    'workspace-to-spec',
    'workspace-to-tickets',
    'workspace-report-bug',
  ]
  for (const name of packagedSkillNames) {
    const detail = await host.ctx.skills.get(name)
    assert.ok(detail, `the plugin registers the ${name} skill`)
    assert.equal(detail.content.startsWith('---'), false, `${name} registered content strips the frontmatter delimiter`)
    assert.equal(detail.content.includes('\n---\n'), false, `${name} registered content carries no frontmatter block`)
    assert.ok(detail.content.startsWith('# '), `${name} registered content keeps its asset heading`)
  }
  for (const removed of ['workspace-run', 'workspace-implement-spec', 'workspace-batch']) {
    assert.equal(skills.some(skill => skill.name === removed), false, `the removed ${removed} skill is not registered`)
    assert.equal(await host.ctx.skills.get(removed), undefined, `the removed /${removed} command has no asset`)
  }

  const dispatchSkill = skills.find(skill => skill.name === 'workspace-dispatch')
  assert.ok(dispatchSkill, 'the plugin registers the one workspace-dispatch skill')
  assert.equal(dispatchSkill.invocation.modelInvocable, false, 'the model cannot invoke workspace-dispatch')
  assert.equal(dispatchSkill.invocation.userInvocable, true, 'the human can invoke /workspace-dispatch')
  const dispatchSkillDetail = await host.ctx.skills.get('workspace-dispatch')
  assert.match(dispatchSkillDetail.content, /ask_user_question/, 'the dispatch skill asks through the native question card')
  assert.match(dispatchSkillDetail.content, /multi_select/, 'the dispatch skill asks for a multi-select card')
  assert.match(dispatchSkillDetail.content, /dispatch_options/, 'the dispatch skill reads the known options read-only')
  assert.match(dispatchSkillDetail.content, /batch_authorize/, 'the dispatch skill tells the controller to authorize a batch')
  assert.match(dispatchSkillDetail.content, /batch_open/, 'the dispatch skill tells the controller to open the batch items')
  assert.match(dispatchSkillDetail.content, /batches\.json/, 'the dispatch skill names the Host-owned batch record')
  assert.match(dispatchSkillDetail.content, /authority_status/, 'the dispatch skill explains the durable run authority')
  assert.match(dispatchSkillDetail.content, /\{workspaceTitle\}\.\{feature\}/, 'the dispatch skill parses title-based short ids')
  assert.match(dispatchSkillDetail.content, /ambiguous/i, 'the dispatch skill describes ambiguous candidates')
  assert.match(dispatchSkillDetail.content, /superagent_review/, 'the dispatch skill keeps the overall review contract')
  assert.match(dispatchSkillDetail.content, /\[DL-DECISION\]/, 'the dispatch skill teaches the explicit decision marker')
  assert.match(dispatchSkillDetail.content, /Ordinary grill, clarification, candidate-selection and initialisation/, 'the dispatch skill keeps ordinary questions unmarked')
  assert.match(dispatchSkillDetail.content, /request_human_decision/, 'the dispatch skill keeps persistent decisions on request_human_decision')
  assert.match(dispatchSkill.description, /\[DL-DECISION\]/, 'the registered dispatch description names the explicit decision marker')
  assert.match(dispatchSkill.description, /ask_user_question/, 'the registered dispatch description points transient decisions at the native question')
  assert.match(dispatchSkill.description, /request_human_decision/, 'the registered dispatch description keeps the persistent decision entry')
  assert.doesNotMatch(dispatchSkill.description, /(?:finalis\w*)[^.]{0,160}request_human_decision|request_human_decision[^.]{0,160}(?:finalis\w*)/i,
    'the registered dispatch description no longer routes finalisation through request_human_decision')

  const grillSkill = skills.find(skill => skill.name === 'workspace-grill-with-docs')
  assert.ok(grillSkill, 'the plugin registers the workspace-grill-with-docs skill')
  assert.equal(grillSkill.provider, 'dsh-superagent-workbench')
  assert.equal(grillSkill.invocation.modelInvocable, false, 'the model cannot invoke workspace-grill-with-docs')
  assert.equal(grillSkill.invocation.userInvocable, true, 'the human can invoke /workspace-grill-with-docs')
  const grillSkillDetail = await host.ctx.skills.get('workspace-grill-with-docs')
  assert.ok(grillSkillDetail.content.trim().length > 0, 'the grill skill has content')
  assert.match(grillSkillDetail.content, /grilling/, 'the grill skill points at the global grilling skill')
  assert.match(grillSkillDetail.content, /domain-modeling/, 'the grill skill points at the global domain-modeling skill')
  assert.match(grillSkillDetail.content, /fallback/i, 'the grill skill carries an embedded fallback')
  assert.match(grillSkillDetail.content, /ask_user_question/, 'the grill skill asks through native DSH question cards')
  assert.match(grillSkillDetail.content, /one question per `ask_user_question` call/, 'the grill skill asks one question per card call')
  assert.match(grillSkillDetail.content, /Prose fallback when `ask_user_question` is unavailable/, 'the grill skill falls back to prose when cards are unavailable')
  assert.match(grillSkillDetail.content, /superagent_context/, 'the grill skill writes Context records with the plugin tool')
  assert.match(grillSkillDetail.content, /human-confirmed/)
  assert.match(grillSkillDetail.content, /决策 \/ 非目标/)
  assert.match(grillSkillDetail.content, /对既有文档的影响/)

  const prefixedWorkflowSkills = {
    'workspace-to-spec': /Do not ask additional requirement questions/,
    'workspace-to-tickets': /Do not write anything until the human explicitly confirms/,
    'workspace-report-bug': /Regression of/,
  }
  for (const [name, semantics] of Object.entries(prefixedWorkflowSkills)) {
    const skill = skills.find(candidate => candidate.name === name)
    assert.ok(skill, `the plugin registers the ${name} skill`)
    assert.equal(skill.provider, 'dsh-superagent-workbench', `${name} keeps the plugin provider`)
    assert.equal(skill.invocation.modelInvocable, false, `the model cannot invoke ${name}`)
    assert.equal(skill.invocation.userInvocable, true, `the human can invoke /${name}`)
    const detail = await host.ctx.skills.get(name)
    assert.ok(detail.content.trim().length > 0, `${name} has content`)
    assert.match(detail.content, semantics, `${name} carries its key workflow semantics`)
    assert.match(skill.description, /plugin-local/i, `${name} description is plugin-local`)
    assert.match(skill.description, /Gitee/, `${name} description says external Gitee work is not part of the flow`)
    if (name === 'workspace-to-tickets' || name === 'workspace-report-bug') {
      assert.match(detail.content, /\[DL-DECISION\]/, `${name} teaches the explicit decision marker`)
      assert.match(detail.content, /Ordinary grill, clarification, candidate-selection and initialisation/, `${name} keeps ordinary questions unmarked`)
      assert.match(detail.content, /request_human_decision/, `${name} keeps persistent decisions on request_human_decision`)
      assert.match(skill.description, /\[DL-DECISION\]/, `${name} registered description names the explicit decision marker`)
      assert.match(skill.description, /ask_user_question/, `${name} registered description uses the native question for finalisation`)
      assert.match(skill.description, /request_human_decision/, `${name} registered description keeps the persistent decision entry`)
      assert.doesNotMatch(skill.description, /(?:finalis\w*)[^.]{0,200}request_human_decision|request_human_decision[^.]{0,200}(?:finalis\w*)/i,
        `${name} registered description no longer routes finalisation through request_human_decision`)
    }
  }
  for (const shortName of ['to-spec', 'to-tickets', 'implement-spec']) {
    assert.equal(
      skills.some(skill => skill.name === shortName),
      false,
      `the plugin does not register the external short name ${shortName}`,
    )
  }

  const handle = await host.ctx.agents.create({
    sessionId: 'bundle-command-agent',
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  try {
    assert.ok(
      host.ctx.commands.find(handle.agent, 'superagent-workspace'),
      'bundle patch registered the panel session command',
    )
    assert.ok(
      host.ctx.commands.find(handle.agent, 'superagent-authority'),
      'bundle patch registered the human-only run-authority command',
    )
  } finally {
    await handle.dispose()
  }
})
