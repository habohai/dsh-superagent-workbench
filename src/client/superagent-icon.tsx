/**
 * The Superagent node logo shared by every entry of this plugin.
 *
 * It was first drawn inline in `src/client/index.tsx` for the Workbench tab
 * chip and guide entry.  The same component is now also the dedicated
 * Settings navigation icon registered under `settings.section.icon` with the
 * section id `superagent`, so the logo is defined exactly once and the
 * Settings shell never falls back to its generic configuration glyph.
 *
 * The logo only uses host theme tokens (`--dsw-alias-*`) and no external
 * assets, so it follows the active DSH theme.  `size` is the square edge in
 * pixels (the guide entry, tab chip and Settings navigation pass their own
 * sizes).  `active` marks the selected Settings row; it keeps the same node
 * drawing and highlights the nodes with the host brand token, while the
 * default inactive rendering stays the original workbench logo.
 */

import type { ReactNode } from 'react'

/** Props accepted by {@link SuperagentIcon}. */
export interface SuperagentIconProps {
  /** Square edge in pixels; defaults to the 16px workbench chip size. */
  size?: number
  /** Whether the owning Settings navigation row is currently selected. */
  active?: boolean
}

const INACTIVE_NODE_COLOR = 'var(--dsw-alias-label-primary)'
const ACTIVE_NODE_COLOR = 'var(--dsw-alias-brand-primary)'

/**
 * Render the Superagent node logo.
 * @param props - icon size and selected state.
 * @returns the inline SVG logo.
 */
export function SuperagentIcon({ size = 16, active = false }: SuperagentIconProps): ReactNode {
  const nodeColor = active ? ACTIVE_NODE_COLOR : INACTIVE_NODE_COLOR
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-superagent-icon
      data-superagent-icon-active={active ? 'true' : 'false'}
      style={{ display: 'block', flex: 'none' }}
    >
      <rect x="2" y="2" width="20" height="20" rx="5" fill="var(--dsw-alias-bg-layer-3)" />
      <circle cx="8" cy="8" r="2.4" fill={nodeColor} />
      <circle cx="16" cy="8" r="2.4" fill={nodeColor} />
      <circle cx="12" cy="16" r="2.4" fill={nodeColor} />
      <path
        d="M9.6 9.9 10.9 13M14.4 9.9 13.1 13M10.4 8h3.2"
        stroke={nodeColor}
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

export default SuperagentIcon
