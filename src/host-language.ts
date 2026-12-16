/**
 * Read the Host-side language choice for model-facing descriptions.
 *
 * DSH's locale service is a Client service. The Host reads the persisted
 * preference through the Settings service instead and falls back to English
 * when no preference is stored or the locale plugin is not active.
 */

import type { Context } from '@deepseek-ai/cordis'

/** Languages this Host bundle has descriptions for. */
export type HostLanguage = 'zh' | 'en'

interface SettingsDescriptor {
  readonly ns?: unknown
  readonly value?: unknown
}

interface SettingsReader {
  describe?: () => readonly SettingsDescriptor[]
}

const cached = new WeakMap<object, HostLanguage>()

function readSettings(ctx: Context): SettingsReader | undefined {
  try {
    return ctx.reflect.get('settings') as SettingsReader | undefined
  } catch {
    return undefined
  }
}

function detect(ctx: Context): HostLanguage {
  try {
    const descriptors = readSettings(ctx)?.describe?.()
    if (!Array.isArray(descriptors)) return 'en'
    const locale = descriptors.find(descriptor => (
      descriptor !== null
      && typeof descriptor === 'object'
      && (descriptor as SettingsDescriptor).ns === 'locale'
    ))
    const value = locale?.value
    if (value === null || typeof value !== 'object') return 'en'
    const preference = (value as { preference?: unknown }).preference
    return typeof preference === 'string' && preference.toLowerCase().startsWith('zh')
      ? 'zh'
      : 'en'
  } catch {
    return 'en'
  }
}

/**
 * Return the Host description language. The preference is read once per
 * plugin context because registered tool/skill descriptions are fixed for
 * that activation.
 * @param ctx - Host context that can resolve the Settings service.
 * @returns `zh` for a stored Chinese preference, otherwise `en`.
 */
export function hostLanguage(ctx: Context): HostLanguage {
  const key = ctx as unknown as object
  const hit = cached.get(key)
  if (hit !== undefined) return hit
  const language = detect(ctx)
  cached.set(key, language)
  return language
}
