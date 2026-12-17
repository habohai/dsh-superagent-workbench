/**
 * External issue content rendered from one local bug ticket.
 *
 * Only the ticket's own bug-report fields are copied. The renderer never reads
 * the Workspace index, other tickets, Worker reports, Context records, or the
 * environment, so unrelated Workspace content cannot leak into an external
 * issue. A resolved credential is redacted if a human accidentally typed it
 * into a field.
 */

/** The subset of a parsed bug ticket that may appear in an external issue. */
export interface ExternalIssueSource {
  /** Feature-qualified local ticket id, such as `demo/02`. */
  id: string
  title: string
  phenomenon?: string
  reproduction?: string
  expected?: string
  actual?: string
  originatingTask?: string
}

/** Title and body ready to send to a tracker. */
export interface ExternalIssueDraft {
  title: string
  body: string
}

function singleLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const text = value.replace(/\s*\r?\n\s*/gu, ' ').replace(/\s+/gu, ' ').trim()
  return text === '' ? undefined : text
}

/**
 * Redact one known secret from rendered text.
 * @param text - rendered issue text.
 * @param secret - the credential value currently in use.
 * @returns text with each exact occurrence replaced by `[redacted]`.
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret === '') return text
  return text.split(secret).join('[redacted]')
}

/**
 * Render the external issue title and body from a local bug ticket.
 *
 * The body maps the title, phenomenon, reproduction steps, expected vs actual
 * behavior, and the originating Task reference. Missing fields are omitted
 * instead of guessed.
 * @param source - whitelisted bug-ticket fields.
 * @param secret - credential to redact if it appears in the ticket text.
 * @returns the issue draft.
 */
export function renderExternalIssueDraft(
  source: ExternalIssueSource,
  secret?: string,
): ExternalIssueDraft {
  const title = redactSecret(singleLine(source.title) ?? `Bug in ${source.id}`, secret)
  const lines = [`# ${title}`, '', '## Bug report', '']
  const fields: Array<[string, string | undefined]> = [
    ['Phenomenon', singleLine(source.phenomenon)],
    ['Reproduction', singleLine(source.reproduction)],
    ['Expected', singleLine(source.expected)],
    ['Actual', singleLine(source.actual)],
    ['Originating Task', singleLine(source.originatingTask)],
  ]
  for (const [label, value] of fields) {
    if (value !== undefined) lines.push(`**${label}:** ${value}`)
  }
  lines.push(
    '',
    '---',
    `Created from local bug ticket \`${source.id}\` in the Superagent Workbench. `
      + 'The local ticket remains the single source of truth.',
  )
  return {
    title,
    body: redactSecret(lines.join('\n'), secret),
  }
}
