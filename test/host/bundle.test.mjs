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
  assert.ok(names.includes('superagent_probe'), 'bundle patch registered the Host tool')

  const batch = await host.ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'bundle-probe-call',
      name: 'superagent_probe',
      arguments: '{}',
    }],
    signal: new AbortController().signal,
  })
  const text = batch.results[0].result.content.map(block => block.text ?? '').join('')
  assert.match(text, /worker\.maxConcurrent=3/)
  assert.match(text, /git\.timeoutMs=120000/)

  const skills = await host.ctx.skills.list()
  assert.ok(skills.some(skill => skill.name === 'superagent-probe'))
})
