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
    'workspace-run',
    'workspace-grill-with-docs',
    'workspace-to-spec',
    'workspace-to-tickets',
    'workspace-implement-spec',
    'workspace-report-bug',
    'workspace-batch',
  ]
  for (const name of packagedSkillNames) {
    const detail = await host.ctx.skills.get(name)
    assert.ok(detail, `the plugin registers the ${name} skill`)
    assert.equal(detail.content.startsWith('---'), false, `${name} registered content strips the frontmatter delimiter`)
    assert.equal(detail.content.includes('\n---\n'), false, `${name} registered content carries no frontmatter block`)
    assert.ok(detail.content.startsWith('# '), `${name} registered content keeps its asset heading`)
  }
  const runSkill = skills.find(skill => skill.name === 'workspace-run')
  assert.ok(runSkill, 'the plugin registers the workspace-run skill')
  assert.equal(runSkill.invocation.modelInvocable, false, 'the model cannot invoke workspace-run')
  assert.equal(runSkill.invocation.userInvocable, true, 'the human can invoke /workspace-run')
  const runSkillDetail = await host.ctx.skills.get('workspace-run')
  assert.match(runSkillDetail.content, /superagent_review/, 'the run skill tells the planning Session to close out with the overall review')

  const batchSkill = skills.find(skill => skill.name === 'workspace-batch')
  assert.ok(batchSkill, 'the plugin registers the workspace-batch skill')
  assert.equal(batchSkill.invocation.modelInvocable, false, 'the model cannot invoke workspace-batch')
  assert.equal(batchSkill.invocation.userInvocable, true, 'the human can invoke /workspace-batch')
  const batchSkillDetail = await host.ctx.skills.get('workspace-batch')
  assert.match(batchSkillDetail.content, /batch_authorize/, 'the batch skill tells the controller to authorize a batch')
  assert.match(batchSkillDetail.content, /batch_open/, 'the batch skill tells the controller to open the batch items')
  assert.match(batchSkillDetail.content, /batches\.json/, 'the batch skill names the Host-owned batch record')
  assert.match(batchSkillDetail.content, /authority_status/, 'the batch skill explains the durable run authority')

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
    'workspace-implement-spec': /thin alias of `workspace-run`/,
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
