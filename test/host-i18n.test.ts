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
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /直接写出要人决定的问题的卡片标题/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /2–3 个具体选项/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /recommendedOptionId（推荐项的 id/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /四个文本行仍然全部必填/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /不提供 options 与推荐项时旧调用照常有效/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /绝不要求或替调用方补造选项/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /标题、四行、结构化选项或推荐项变化才再发一条/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /运行授权、needs-decision 票、重大修复请求等持久人类决定仍走这条入口或现有的飞书授权卡\/决策卡与总控/u,
    'request_human_decision is the explicit entry for persistent human decisions, with the existing Feishu cards and controller')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /显式决策提问双通道/u,
    'the description names the dual-channel explicit decision question for real-time DL decisions')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /原生 ask_user_question/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /\[DL-DECISION\]/u)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /普通 grill、澄清、选候选与初始化提问不得带该标记/u,
    'ordinary questions never carry the explicit decision marker')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /定稿提问列出本次待定稿的票并至少提供「定稿」「先放着」/u,
    'the finalisation question lists the tickets and offers 定稿 and 先放着')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /只有用户明确选择或回答「定稿」后才用 set_execution 把票改为 pending/u,
    'only an explicit 定稿 choice or answer lets set_execution move tickets to pending')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /拆票\/建票确认、选择「先放着」、沉默、跳过或时间流逝都不算同意/u,
    'ticket confirmations, 先放着, silence, skip and time passing are not consent')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /定稿只把 draft 推为 pending，与运行授权分开/u,
    'finalising is separate from run authorization')
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /不并入 \/workspace-dispatch、派发选择或运行授权问题/u,
    'the finalisation question never merges /workspace-dispatch or authorization questions')
  assert.doesNotMatch(TASK_TOOL_DESCRIPTION_ZH, /唯一的人类升级入口|唯一的人类升级/u,
    'request_human_decision is no longer described as the sole human escalation entry')
  assert.doesNotMatch(TASK_TOOL_DESCRIPTION_ZH, /凡需要人在会话里拍板的事都必须走这个入口/u,
    'persistent request_human_decision is no longer the only route for a person to settle a session question')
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

test('the two finalisation-aware Chinese skill descriptions route real-time decisions to the explicit decision question and persistent decisions to request_human_decision', () => {
  for (const [name, text] of [
    ['workspace-to-tickets', WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH],
    ['workspace-report-bug', WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH],
  ] as const) {
    assert.match(text, /显式决策提问双通道/u, `${name} names the dual-channel explicit decision question`)
    assert.match(text, /同一问题会同时出现在 DSH 与飞书[^。]*先答生效/u, `${name} offers the marked question on DSH and Feishu with first answer wins`)
    assert.match(text, /定稿、重定稿、改范围等/u, `${name} names finalisation, re-finalisation and scope change as real-time decisions`)
    assert.match(text, /提问(?:必须)?列出本次待定稿的[^。]*票[^。]*至少提供「定稿」「先放着」/u,
      `${name} lists the tickets to finalise and offers 定稿 and 先放着`)
    assert.match(text, /只有用户明确选择或回答「定稿」之(?:后|后才)/u,
      `${name} requires an explicit 定稿 choice or answer before set_execution pending`)
    assert.match(text, /选择「先放着」、沉默、跳过、未作答或时间流逝都不算同意/u,
      `${name} says 先放着, silence, skip, unanswered question and time passing are not consent`)
    assert.match(text, /定稿只把 draft 推为 pending，与运行授权分开/u, `${name} separates finalising from run authorization`)
    assert.match(text, /定稿提问[^。]*不并入[^。]*\/workspace-dispatch[^。]*运行授权问题/u,
      `${name} keeps /workspace-dispatch and authorization questions out of the finalisation question`)
    assert.match(text, /运行授权、needs-decision 票、重大修复等持久拍板仍走 superagent_task 的 request_human_decision/u,
      `${name} keeps persistent decisions on request_human_decision`)
    assert.match(text, /现有的飞书授权卡\/决策卡与总控/u, `${name} keeps the existing Feishu cards and controller for persistent decisions`)
    assert.match(text, /request_human_decision 只负责这些持久人类决定，不覆盖上面的实时拍板/u,
      `${name} scopes request_human_decision to persistent decisions rather than every escalation`)
    assert.doesNotMatch(text, /唯一/u, `${name} no longer calls request_human_decision the only escalation entry`)
    assert.doesNotMatch(text, /(?:定稿|重定稿)[^。]{0,100}request_human_decision|request_human_decision[^。]{0,100}(?:定稿|重定稿)/u,
      `${name} never routes finalisation through request_human_decision`)
  }
  assert.match(WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH, /此前的拆票确认、\/workspace-dispatch 勾选、选择「先放着」、沉默、跳过、未作答或时间流逝都不算同意/u,
    'workspace-to-tickets rejects the earlier breakdown confirmation, dispatch selection, 先放着, silence, skip and time passing as consent')
  assert.match(WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH, /只有用户明确选择或回答「定稿」之后，才对每张列出的票调用 superagent_task 的 set_execution（state: pending）定稿/u,
    'workspace-to-tickets calls set_execution pending only after an explicit 定稿 answer')
  assert.match(WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH, /建票\/导入确认、选择「先放着」、沉默、跳过、未作答或时间流逝都不算同意/u,
    'workspace-report-bug rejects ticket creation/import confirmation, 先放着, silence, skip and time passing as consent')
  assert.match(WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH, /只有用户明确选择或回答「定稿」之后才调用 superagent_task 的 set_execution（state: pending）定稿/u,
    'workspace-report-bug calls set_execution pending only after an explicit 定稿 answer')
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
  assert.match(repair, /options/u, 'the repair description exposes the optional structured choices')
  assert.match(repair, /recommendedOptionId/u, 'the repair description exposes the optional recommendation')
  assert.match(repair, /humanTitle 直接写要人决定的问题/u, 'humanTitle is the direct question the person decides')
  assert.match(repair, /决策卡标题/u, 'humanTitle is described as the decision card title')
  assert.match(repair, /2–3 个具体选项/u, 'the decision card asks for 2–3 concrete options')
  assert.match(repair, /推荐/u, 'the structured choices name a recommended option')
  assert.match(repair, /不传 options 时旧四行契约照常可用/u, 'omitting options keeps the legacy four-line contract')
  assert.match(repair, /只读卡降级/u, 'a card without options degrades to read-only')
  assert.match(repair, /routine 请求永远不通知，也不带选项/u, 'routine requests never carry options')
  assert.match(repair, /不会把 id、role 这类技术字段写进人话正文/u,
    'the structured fields stay technical data and never enter the human message')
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
