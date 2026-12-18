/**
 * Host description localization.
 *
 * Tool and skill descriptions are registered once when the plugin activates.
 * The language is therefore chosen at registration time; changing the DSH
 * language later only updates the Client until the Host reloads.
 *
 * There is no central translation table: every tool/skill definition file
 * carries its own Chinese text next to the English it translates and passes
 * that text to `localizeHostText` at the point where the description is built.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { hostLanguage } from './host-language.js'

/**
 * Translate one Host description when the activation language is Chinese.
 * The Chinese text is supplied by the definition that owns the description;
 * a missing Chinese text deliberately falls back to the English original.
 * @param ctx - Host context carrying the stored language.
 * @param english - the English description registered by the plugin.
 * @param chinese - the Chinese description owned by the same definition file.
 * @returns the Chinese description when available in zh, otherwise English.
 */
export function localizeHostText(ctx: Context, english: string, chinese?: string): string {
  return hostLanguage(ctx) === 'zh' ? chinese ?? english : english
}

/**
 * Register a plugin tool whose descriptions were localized by the definition
 * file that owns them (through `localizeHostText`). Tool names, parameter
 * names, enum values and execution stay untouched.
 * @param ctx - Host context carrying `tools`.
 * @param definition - tool definition built by `defineTool`.
 * @returns the tool registry disposer.
 */
export function registerHostTool(ctx: Context, definition: ToolDefinition): () => void {
  return ctx.tools.register(definition)
}
