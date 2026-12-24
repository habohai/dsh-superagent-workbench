/**
 * Helpers for carrying a calling Agent's current model route into the child
 * subagents this plugin starts explicitly.
 */

import type { AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'

/** Minimal shape of an Agent's current-model access, for Host and test principals. */
export interface ModelCurrentCarrier {
  readonly model?: { current(): Readonly<ModelSelection> | undefined }
}

/**
 * Build explicit child agent options from an Agent's current model selection.
 * A minimal test principal without a live model simply contributes no route.
 * @param agent - the calling Agent, or a minimal principal, when one exists.
 * @returns child agent options, or undefined when no complete route is named.
 */
export function agentModelOptions(agent: ModelCurrentCarrier | undefined): AgentOptions | undefined {
  return modelSelectionOptions(agent?.model?.current())
}

/**
 * Build the explicit child `agentOptions` for one current model selection.
 * An absent reasoning effort stays absent so the selected route resolves its
 * own adapter default instead of pinning one here.
 * @param selection - the calling Agent's `model.current()` choice.
 * @returns child agent options, or undefined when the caller names no complete route.
 */
export function modelSelectionOptions(selection: Readonly<ModelSelection> | undefined): AgentOptions | undefined {
  if (selection === undefined) return undefined
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

/**
 * Whether two complete model selections name the same provider, model and
 * reasoning effort. An absent effort is its own value, matching
 * `agent.model.select()`'s no-op comparison.
 * @param left - one selection, or none.
 * @param right - the other selection.
 * @returns whether the two selections agree.
 */
export function sameModelSelection(
  left: Readonly<ModelSelection> | undefined,
  right: Readonly<ModelSelection> | undefined,
): boolean {
  return left === right || (left !== undefined && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}
