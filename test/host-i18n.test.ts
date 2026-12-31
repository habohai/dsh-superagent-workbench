import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { localizeHostText } from '../src/host-i18n.js'
import { CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH } from '../src/context-brief-tools.js'
import { CONTEXT_TOOL_DESCRIPTION_ZH } from '../src/context-tools.js'
import { FINAL_REVIEW_TOOL_DESCRIPTION_ZH } from '../src/final-review-tools.js'
import { INIT_TOOL_DESCRIPTION_ZH } from '../src/init-tools.js'
import {
  PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH,
  PORTFOLIO_TOOL_DESCRIPTION_ZH,
} from '../src/portfolio-controller-tools.js'
import { REPAIR_SKILL_DESCRIPTION_ZH, REPAIR_TOOL_DESCRIPTION_ZH } from '../src/repair-command.js'
import { RUN_RECOVERY_TOOL_DESCRIPTION_ZH } from '../src/run-recovery-tools.js'
import {
  WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH,
  WORKSPACE_GRILL_WITH_DOCS_SKILL_DESCRIPTION_ZH,
  WORKSPACE_INIT_SKILL_DESCRIPTION_ZH,
  WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH,
  WORKSPACE_TO_SPEC_SKILL_DESCRIPTION_ZH,
  WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH,
} from '../src/skills.js'
import { TASK_PACKET_TOOL_DESCRIPTION_ZH } from '../src/task-packet-tools.js'
import { TASK_TOOL_DESCRIPTION_ZH } from '../src/task-tools.js'
import { WORKSPACE_TOOL_DESCRIPTION_ZH } from '../src/tools.js'
import { WORKER_TOOL_DESCRIPTION_ZH } from '../src/worker-tools.js'
import { WORKSPACE_RUN_TOOL_DESCRIPTION_ZH } from '../src/workspace-run-tools.js'

function context(preference: 'zh' | 'en' | undefined): Context {
  return {
    reflect: {
      get: (name: string) => name === 'settings'
        ? {
          describe: () => [{
            ns: 'locale',
            value: preference === undefined ? undefined : { preference },
          }],
        }
        : undefined,
    },
  } as unknown as Context
}

test('localizeHostText returns the Chinese text supplied by the definition in a zh locale', () => {
  assert.equal(
    localizeHostText(context('zh'), 'Workspace operation to perform.', '要执行的 Workspace 操作。'),
    '要执行的 Workspace 操作。',
  )
})

test('localizeHostText keeps the English description in an en locale even when Chinese text is supplied', () => {
  assert.equal(
    localizeHostText(context('en'), 'Workspace operation to perform.', '要执行的 Workspace 操作。'),
    'Workspace operation to perform.',
  )
  assert.equal(
    localizeHostText(context(undefined), 'Workspace operation to perform.', '要执行的 Workspace 操作。'),
    'Workspace operation to perform.',
  )
})

test('localizeHostText falls back to English when the definition supplies no Chinese text', () => {
  assert.equal(
    localizeHostText(context('zh'), 'Description without a Chinese text.'),
    'Description without a Chinese text.',
  )
  assert.equal(
    localizeHostText(context('zh'), 'Description without a Chinese text.', undefined),
    'Description without a Chinese text.',
  )
})

test('the repository has no central host description translation table', () => {
  const root = new URL('../../', import.meta.url)
  assert.equal(existsSync(new URL('src/host-description-zh.ts', root)), false)
})

const CJK = /[\u3400-\u9fff]/

test('the Chinese superagent_task description documents the human escalation entry', () => {
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /request_human_decision/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /要你决定什么/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /不改变票的执行状态/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /Worker 报 needs-decision/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /会话里拍板/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /不碰任何票、run 或授权/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /只在对话里说一遍不会发飞书/u)
})

test('the DL skill copy marks transient finalisation questions and keeps persistent decisions on request_human_decision', () => {
  for (const [name, text] of [
    ['workspace-dispatch', WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH],
    ['workspace-to-tickets', WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH],
    ['workspace-report-bug', WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH],
  ] as const) {
    assert.match(text, /\[DL-DECISION\]/u, `${name} names the canonical explicit decision marker`)
    assert.match(text, /header/u, `${name} puts the marker in the ask_user_question header`)
    assert.match(text, /ask_user_question/u, `${name} uses the native question for finalisation`)
    assert.match(text, /(?:定稿|重定稿)/u, `${name} applies the marker to finalisation questions`)
    assert.match(text, /普通 grill、澄清、选候选与初始化提问不得带该标记/u,
      `${name} forbids the marker on ordinary grill/clarification/init questions`)
    assert.match(text, /request_human_decision/u, `${name} names the explicit persistent entry`)
    assert.match(text, /持久拍板[^。]*request_human_decision/u,
      `${name} keeps persistent needs-decision/authorization decisions on request_human_decision`)
    assert.match(text, /只在对话里(问|说一遍)不会(发飞书|产生飞书通知)/u,
      `${name} says a prose question alone never reaches Feishu`)
    assert.doesNotMatch(text, /(?:定稿|重定稿)[^。]{0,100}request_human_decision|request_human_decision[^。]{0,100}(?:定稿|重定稿)/u,
      `${name} no longer routes transient finalisation through request_human_decision`)
  }
  assert.match(WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH, /四行/u)
  assert.match(WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH, /短暂的定稿\/重定稿提问不同/u,
    'workspace-dispatch distinguishes transient finalisation questions from persistent decisions')
})

test('the Chinese superagent_workspace description documents the delivery-summary entry', () => {
  assert.match(WORKSPACE_TOOL_DESCRIPTION_ZH, /set-delivery-summary/u)
  assert.match(WORKSPACE_TOOL_DESCRIPTION_ZH, /交付消息/u)
  assert.match(WORKSPACE_TOOL_DESCRIPTION_ZH, /人话标题/u)
})

test('the Chinese superagent_portfolio description documents the major repair human text', () => {
  const repair = PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH
  assert.match(repair, /humanTitle/u)
  assert.match(repair, /humanDecide/u)
  assert.match(repair, /humanHowToReply/u)
  assert.match(repair, /四行/u)
  assert.match(repair, /routine 请求永远不通知/u)
  assert.match(repair, /结算或关闭后不再通知/u)
  assert.match(repair, /绝不等于批准/u)
  assert.match(PORTFOLIO_TOOL_DESCRIPTION_ZH, /delegate/u, 'the base description still documents the scheduling actions')
})

test('every tool and skill definition file exports its own Chinese text', () => {
  const texts: Record<string, string> = {
    CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH,
    CONTEXT_TOOL_DESCRIPTION_ZH,
    FINAL_REVIEW_TOOL_DESCRIPTION_ZH,
    INIT_TOOL_DESCRIPTION_ZH,
    PORTFOLIO_TOOL_DESCRIPTION_ZH,
    REPAIR_SKILL_DESCRIPTION_ZH,
    REPAIR_TOOL_DESCRIPTION_ZH,
    RUN_RECOVERY_TOOL_DESCRIPTION_ZH,
    TASK_PACKET_TOOL_DESCRIPTION_ZH,
    TASK_TOOL_DESCRIPTION_ZH,
    WORKER_TOOL_DESCRIPTION_ZH,
    WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH,
    WORKSPACE_GRILL_WITH_DOCS_SKILL_DESCRIPTION_ZH,
    WORKSPACE_INIT_SKILL_DESCRIPTION_ZH,
    WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH,
    WORKSPACE_RUN_TOOL_DESCRIPTION_ZH,
    WORKSPACE_TO_SPEC_SKILL_DESCRIPTION_ZH,
    WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH,
    WORKSPACE_TOOL_DESCRIPTION_ZH,
  }
  for (const [name, text] of Object.entries(texts)) {
    assert.match(text, CJK, `${name} carries Chinese text in its own definition file`)
  }
})
