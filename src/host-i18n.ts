/**
 * Host description localization.
 *
 * Tool and skill descriptions are registered once when the plugin activates.
 * The language is therefore chosen at registration time; changing the DSH
 * language later only updates the Client until the Host reloads.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HOST_DESCRIPTION_ZH } from './host-description-zh.js'
import { hostLanguage } from './host-language.js'

function localizeSchemaDescription(ctx: Context, value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => localizeSchemaDescription(ctx, item))
  if (value === null || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description' && typeof child === 'string') {
      result[key] = localizeHostText(ctx, child)
    } else if (child !== null && typeof child === 'object') {
      result[key] = localizeSchemaDescription(ctx, child)
    } else {
      result[key] = child
    }
  }
  return result
}

/**
 * Translate one known Host description when the activation language is
 * Chinese; leave it untouched for English or for an unknown string.
 * @param ctx - Host context carrying the stored language.
 * @param english - the English description registered by the plugin.
 * @returns the Chinese description, or the English original.
 */
export function localizeHostText(ctx: Context, english: string): string {
  return hostLanguage(ctx) === 'zh' ? HOST_DESCRIPTION_ZH[english] ?? english : english
}

/**
 * Register a plugin tool after localizing its top-level and parameter
 * descriptions. Tool names, parameter names, enum values and execution stay
 * untouched.
 * @param ctx - Host context carrying `tools` and settings.
 * @param definition - tool definition built by `defineTool`.
 * @returns the tool registry disposer.
 */
export function registerHostTool(ctx: Context, definition: ToolDefinition): () => void {
  if (hostLanguage(ctx) !== 'zh') return ctx.tools.register(definition)
  return ctx.tools.register({
    ...definition,
    description: localizeHostText(ctx, definition.description),
    parameters: localizeSchemaDescription(ctx, definition.parameters) as Record<string, unknown>,
  })
}
