/**
 * Feishu inbound image / file attachments for the Portfolio Controller channel
 * (controller-feishu-channel/07).
 *
 * The channel accepts `image`, `file` and attachment-carrying `post` messages
 * from the bound owner p2p.  A resource is downloaded through
 * `lark-cli im +messages-resources-download --as bot` and then staged in the
 * receiving DSH Session through the Host `fileUploads` service, so the queued
 * `sessionController.prompt` carries a real DSH attachment receipt instead of
 * a local path.  `sessionController.prompt` admits that receipt into the
 * Session's user message as a native image / file content block.
 *
 * This module owns only the attachment-specific pieces: reading resource
 * markers out of the lark-cli-rendered message content, the lark-cli download
 * subprocess, image format sniffing, and the host attachment-host adapter.
 * The channel keeps the binding gate, message_id dedupe, ordering and turn
 * origin shared with text messages.
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

/** Message resource kinds this ticket accepts. */
export type ControllerFeishuAttachmentKind = 'image' | 'file'

/** One resource marker read from an inbound Feishu message content. */
export interface ControllerFeishuInboundAttachment {
  readonly kind: ControllerFeishuAttachmentKind
  /** Feishu resource key: `img_…` for an image, `file_…` for a file. */
  readonly key: string
  /** Display file name when the message content carried one. */
  readonly name?: string
}

/** The raster image media types the DSH attachment service accepts. */
export type ControllerFeishuImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/* -------------------------------------------------------------------------- */
/* Resource markers in inbound message content                                */
/* -------------------------------------------------------------------------- */

const IMAGE_MARKER = /!\[Image\]\(([^()\s]+)\)/gu
const FILE_TAG = /<file\b[^>]*>/gu
const TAG_ATTRIBUTE = /([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu

/**
 * Read the image / file resource markers of one inbound message.
 *
 * lark-cli pre-renders `content` to human-readable text: an image is
 * `![Image](img_xxx)` and a file is `<file key="file_xxx" name="…"/>`.  A
 * raw Feishu V2 `content` (the JSON string of the message body) is accepted
 * too: `{"image_key":…}`, `{"file_key":…, "file_name":…}`, and a `post`
 * document whose paragraphs carry `img` elements (its attachment zone is the
 * `files` array).
 * @param messageType - the Feishu `message_type` of the message.
 * @param content - the event content, object or string.
 * @returns the ordered resource markers found; empty for an unsupported shape.
 */
export function controllerFeishuInboundAttachments(
  messageType: string,
  content: unknown,
): ControllerFeishuInboundAttachment[] {
  const record = parseContentRecord(content)
  if (messageType === 'image') {
    if (record !== undefined) {
      const key = firstString(record.image_key)
      if (key !== undefined) return [{ kind: 'image', key }]
    }
    return typeof content === 'string'
      ? uniqueAttachments(attachmentMarkersInText(content).filter(item => item.kind === 'image'))
      : []
  }
  if (messageType === 'file') {
    if (record !== undefined) {
      const key = firstString(record.file_key)
      if (key !== undefined) {
        const name = firstString(record.file_name)
        return [{ kind: 'file', key, ...(name === undefined ? {} : { name }) }]
      }
    }
    return typeof content === 'string'
      ? uniqueAttachments((attachmentMarkersInText(content)).filter(item => item.kind === 'file'))
      : []
  }
  if (messageType === 'post') {
    const fromRecord = record === undefined ? [] : postRecordAttachments(record)
    const fromText = typeof content === 'string' ? attachmentMarkersInText(content) : []
    return uniqueAttachments([...fromRecord, ...fromText])
  }
  return []
}

/**
 * Remove the resource placeholders this module resolved so the human text
 * block stays readable when the attachment is also injected.
 * @param text - the flattened message text.
 * @returns the text with `![Image](…)` / `<file …/>` markers removed.
 */
export function stripControllerFeishuAttachmentMarkers(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(IMAGE_MARKER, '')
    .replace(FILE_TAG, '')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function parseContentRecord(content: unknown): Record<string, unknown> | undefined {
  if (isRecord(content)) return content
  if (typeof content !== 'string') return undefined
  try {
    const parsed = JSON.parse(content) as unknown
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function attachmentMarkersInText(text: string): ControllerFeishuInboundAttachment[] {
  const attachments: ControllerFeishuInboundAttachment[] = []
  for (const match of text.matchAll(IMAGE_MARKER)) {
    const key = firstString(match[1])
    if (key !== undefined) attachments.push({ kind: 'image', key })
  }
  for (const match of text.matchAll(FILE_TAG)) {
    const attributes = tagAttributes(match[0])
    const key = firstString(attributes.key)
    if (key === undefined) continue
    const name = firstString(attributes.name)
    attachments.push({ kind: 'file', key, ...(name === undefined ? {} : { name }) })
  }
  return attachments
}

function tagAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  for (const match of tag.matchAll(TAG_ATTRIBUTE)) {
    const name = firstString(match[1])
    if (name === undefined) continue
    attributes[name] = decodeAttribute(match[2] ?? match[3] ?? '')
  }
  return attributes
}

function decodeAttribute(value: string): string {
  return value
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&')
}

function postRecordAttachments(value: Record<string, unknown>): ControllerFeishuInboundAttachment[] {
  const attachments: ControllerFeishuInboundAttachment[] = []
  const bodies: Record<string, unknown>[] = [value]
  for (const locale of ['zh_cn', 'en_us', 'ja_jp'] as const) {
    const localized = value[locale]
    if (isRecord(localized)) bodies.push(localized)
  }
  for (const body of bodies) {
    if (Array.isArray(body.content)) {
      for (const paragraph of body.content) {
        if (!Array.isArray(paragraph)) continue
        for (const element of paragraph) {
          if (!isRecord(element)) continue
          if (element.tag !== 'img' && element.tag !== 'image') continue
          const key = firstString(element.image_key)
          if (key !== undefined) attachments.push({ kind: 'image', key })
        }
      }
    }
    if (Array.isArray(body.files)) {
      for (const entry of body.files) {
        if (!isRecord(entry)) continue
        const key = firstString(entry.file_key)
        if (key === undefined) continue
        const name = firstString(entry.file_name) ?? firstString(entry.name)
        attachments.push({ kind: 'file', key, ...(name === undefined ? {} : { name }) })
      }
    }
  }
  return attachments
}

function uniqueAttachments(items: readonly ControllerFeishuInboundAttachment[]): ControllerFeishuInboundAttachment[] {
  const seen = new Set<string>()
  const out: ControllerFeishuInboundAttachment[] = []
  for (const item of items) {
    const id = `${item.kind}\u0000${item.key}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* Image format sniffing                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Identify the raster format of downloaded image bytes by their signature.
 * Only the formats DSH image admission accepts are recognised.
 * @param data - downloaded image bytes.
 * @returns the exact media type, or undefined for an unsupported/corrupt file.
 */
export function controllerFeishuImageMediaType(data: Uint8Array): ControllerFeishuImageMediaType | undefined {
  if (
    data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && ascii(data, 0, 4) === 'GIF8') return 'image/gif'
  if (data.length >= 12 && ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

function ascii(data: Uint8Array, start: number, end: number): string {
  let out = ''
  for (let index = start; index < end && index < data.length; index += 1) out += String.fromCharCode(data[index] ?? 0)
  return out
}

/* -------------------------------------------------------------------------- */
/* Failure codes and readable feedback                                         */
/* -------------------------------------------------------------------------- */

/** Why one inbound attachment could not be injected. */
export type ControllerFeishuAttachmentFailureCode =
  | 'download'
  | 'permission'
  | 'unsupported-format'
  | 'attachment-unavailable'
  | 'storage'

/** An attachment failure carrying the routing code used for Feishu feedback. */
export class ControllerFeishuAttachmentError extends Error {
  readonly code: ControllerFeishuAttachmentFailureCode

  constructor(code: ControllerFeishuAttachmentFailureCode, message: string) {
    super(message)
    this.name = 'ControllerFeishuAttachmentError'
    this.code = code
  }
}

const FAILURE_DETAIL_LIMIT = 500

/**
 * Build the readable Feishu reply for one failed inbound attachment.
 * @param kind - image / file (undefined when the kind is unknown).
 * @param code - the classified failure.
 * @param detail - optional lark-cli / DSH error detail.
 * @returns one short plain-text message for the triggering Feishu message.
 */
export function controllerFeishuAttachmentFailureText(
  kind: ControllerFeishuAttachmentKind | undefined,
  code: ControllerFeishuAttachmentFailureCode,
  detail?: string,
): string {
  const label = kind === 'image' ? '图片' : kind === 'file' ? '文件' : '附件'
  switch (code) {
    case 'permission':
      return `无法读取这条消息里的${label}：机器人没有读取消息资源的权限（需要 im:message:readonly）。`
        + '请给专用机器人开通权限后重新发送。'
    case 'unsupported-format':
      return `无法处理这条消息里的${label}：图片格式不受支持，仅支持 PNG、JPEG、WebP、GIF。`
    case 'attachment-unavailable':
      return `无法把这条消息里的${label}送入总控：当前 Host 没有提供 DSH 附件能力。`
    case 'storage':
      return `无法把这条消息里的${label}保存为 DSH 附件：${clipFailureDetail(detail)}`
    case 'download':
      return `无法下载这条消息里的${label}：${clipFailureDetail(detail)}`
  }
}

function clipFailureDetail(detail: string | undefined): string {
  const value = typeof detail === 'string' ? detail.trim() : ''
  if (value === '') return '未知错误'
  return value.length <= FAILURE_DETAIL_LIMIT ? value : `${value.slice(0, FAILURE_DETAIL_LIMIT)}…`
}

/** Classify one raw error into an attachment failure code for feedback. */
export function controllerFeishuAttachmentFailureCode(
  error: unknown,
  fallback: ControllerFeishuAttachmentFailureCode,
): ControllerFeishuAttachmentFailureCode {
  return error instanceof ControllerFeishuAttachmentError ? error.code : fallback
}

/** Stable idempotency key for one message's attachment-failure feedback. */
export function controllerFeishuAttachmentFailureIdempotencyKey(messageId: string): string {
  const digest = createHash('sha256')
    .update(`controller-feishu-attachment-error\u0000${messageId}`)
    .digest('hex')
  return `sa-fa-${digest.slice(0, 40)}`
}

/* -------------------------------------------------------------------------- */
/* lark-cli resource download                                                  */
/* -------------------------------------------------------------------------- */

/** One resource download request (the message that carries the resource). */
export interface ControllerFeishuAttachmentDownloadRequest {
  readonly messageId: string
  readonly kind: ControllerFeishuAttachmentKind
  readonly fileKey: string
  readonly name?: string
}

/** Downloaded resource bytes. */
export interface ControllerFeishuAttachmentDownloadResult {
  readonly data: Uint8Array
}

/** Downloads one Feishu message resource; the default calls lark-cli. */
export type ControllerFeishuAttachmentDownloader = (
  request: ControllerFeishuAttachmentDownloadRequest,
) => Promise<ControllerFeishuAttachmentDownloadResult>

/** Collected-output reader subset of the Host subprocess handle. */
export interface ControllerFeishuAttachmentOutputReader {
  readFrom(offset: number): { text: string }
}

/** One collected-output handle of a resource-download subprocess invocation. */
export interface ControllerFeishuAttachmentSubprocessHandle {
  readonly collected?: {
    readonly stdout?: ControllerFeishuAttachmentOutputReader
    readonly stderr?: ControllerFeishuAttachmentOutputReader
  }
  readonly done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
}

/** Structural subset of the Host subprocess service's collect-mode spawn. */
export interface ControllerFeishuAttachmentSubprocessRuntime {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: {
      stdin: { readonly data: string }
      stdout: { readonly maxBytes: number }
      stderr: { readonly maxBytes: number }
    }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): ControllerFeishuAttachmentSubprocessHandle
}

/** Options of the default `lark-cli im +messages-resources-download` downloader. */
export interface ControllerFeishuAttachmentDownloaderOptions {
  subprocess?: ControllerFeishuAttachmentSubprocessRuntime
  command?: string
  profile?: string | (() => string)
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** Wall-clock limit of one resource download invocation. */
export const CONTROLLER_FEISHU_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000

/** Bounded collected stdout / stderr per download invocation. */
const DOWNLOAD_OUTPUT_MAX_BYTES = 256 * 1024

/** Grace period the subprocess service has to terminate a timed-out download. */
const DOWNLOAD_TERMINATION_GRACE_MS = 2_000

/**
 * Build the default attachment downloader: one
 * `lark-cli im +messages-resources-download --as bot` call, on the
 * dedicated-bot profile, into a private temporary working directory.
 *
 * The command must exit 0 and report the saved path in `data.saved_path`.
 * The downloaded file is read back and handed on as bytes only; the
 * temporary directory is always removed.  A spawn failure, timeout, non-zero
 * exit, missing output or unreadable file throws a
 * {@link ControllerFeishuAttachmentError} with a readable detail.
 */
export function createControllerFeishuAttachmentDownloader(
  options: ControllerFeishuAttachmentDownloaderOptions = {},
): ControllerFeishuAttachmentDownloader {
  const command = nonEmptyText(options.command) ?? 'lark-cli'
  const timeoutMs = positiveMs(options.timeoutMs, CONTROLLER_FEISHU_ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
  const profileValue = (): string => {
    try {
      const value = options.profile
      return typeof value === 'function' ? nonEmptyText(value()) ?? '' : nonEmptyText(value) ?? ''
    } catch {
      return ''
    }
  }

  return async (request: ControllerFeishuAttachmentDownloadRequest): Promise<ControllerFeishuAttachmentDownloadResult> => {
    const subprocess = options.subprocess
    if (subprocess === undefined) {
      throw new ControllerFeishuAttachmentError(
        'download',
        'the Host has no subprocess service (ctx.subprocess), so lark-cli im +messages-resources-download cannot be called',
      )
    }
    const profile = profileValue()
    const scratch = await mkdtemp(join(tmpdir(), 'controller-feishu-attachment-'))
    const outputName = attachmentOutputName(request)
    try {
      const argv = [
        command,
        ...(profile === '' ? [] : ['--profile', profile]),
        'im',
        '+messages-resources-download',
        '--as',
        'bot',
        '--message-id',
        request.messageId,
        '--file-key',
        request.fileKey,
        '--type',
        request.kind,
        '--output',
        outputName,
      ]
      const controller = new AbortController()
      let handle: ControllerFeishuAttachmentSubprocessHandle
      try {
        handle = subprocess.spawn({
          argv,
          cwd: scratch,
          stdio: {
            stdin: { data: '' },
            stdout: { maxBytes: DOWNLOAD_OUTPUT_MAX_BYTES },
            stderr: { maxBytes: DOWNLOAD_OUTPUT_MAX_BYTES },
          },
          graceMs: DOWNLOAD_TERMINATION_GRACE_MS,
          signal: controller.signal,
          ...(options.env === undefined ? {} : { env: options.env }),
        })
      } catch (error) {
        throw new ControllerFeishuAttachmentError(
          'download',
          `lark-cli im +messages-resources-download could not start: ${errorText(error)}`,
        )
      }

      let timer: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      try {
        const timeout = new Promise<'timeout'>((resolveTimeout) => {
          timer = setTimeout(() => {
            timedOut = true
            controller.abort()
            try {
              handle.terminate()
            } catch {
              // Termination is best effort; the abort signal already started it.
            }
            resolveTimeout('timeout')
          }, timeoutMs)
        })
        const completed = handle.done.then(outcome => ({ outcome }))
        const raced = await Promise.race([completed, timeout])
        if (raced === 'timeout' || timedOut) {
          throw new ControllerFeishuAttachmentError(
            'download',
            `lark-cli im +messages-resources-download timed out after ${timeoutMs}ms`,
          )
        }
        const outcome = raced.outcome
        if (outcome.exitCode !== 0) {
          const stdout = collectedOutput(handle, 'stdout').trim()
          const stderr = collectedOutput(handle, 'stderr').trim()
          const detail = [stderr, stdout].filter(text => text !== '').join('\n')
          const exit = outcome.exitCode === null
            ? `signal ${outcome.signal ?? 'unknown'}`
            : `exit code ${outcome.exitCode}`
          throw new ControllerFeishuAttachmentError(
            isPermissionFailure(detail) ? 'permission' : 'download',
            `lark-cli im +messages-resources-download failed (${exit})${detail === '' ? '' : `: ${detail}`}`,
          )
        }
        const stdout = collectedOutput(handle, 'stdout')
        const evidence = parseDownloadOutput(stdout)
        const candidates = [
          ...(evidence.savedPath === undefined ? [] : [evidence.savedPath]),
          outputName,
        ]
        let bytes: Uint8Array | undefined
        for (const candidate of candidates) {
          const absolute = isAbsolute(candidate) ? candidate : resolve(scratch, candidate)
          if (!isInside(scratch, absolute)) continue
          try {
            bytes = new Uint8Array(await readFile(absolute))
            break
          } catch {
            // Try the next reported location.
          }
        }
        if (bytes === undefined) {
          throw new ControllerFeishuAttachmentError(
            'download',
            'lark-cli im +messages-resources-download reported success but no downloaded file could be read',
          )
        }
        if (evidence.sizeBytes !== undefined && evidence.sizeBytes !== bytes.byteLength) {
          throw new ControllerFeishuAttachmentError(
            'download',
            `lark-cli im +messages-resources-download reported ${evidence.sizeBytes} bytes but the downloaded file has ${bytes.byteLength}`,
          )
        }
        return { data: bytes }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function attachmentOutputName(request: ControllerFeishuAttachmentDownloadRequest): string {
  const preferred = sanitizeFileName(request.name)
  if (preferred !== undefined) return preferred
  const key = sanitizeFileName(request.fileKey)
  if (key !== undefined) return key
  return request.kind === 'image' ? 'image' : 'file'
}

function sanitizeFileName(name: string | undefined): string | undefined {
  if (typeof name !== 'string') return undefined
  const leaf = name.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').trim().replace(/^\.+/u, '')
  if (leaf === '' || leaf === '.' || leaf === '..') return undefined
  return leaf.length <= 120 ? leaf : leaf.slice(0, 120)
}

function collectedOutput(handle: ControllerFeishuAttachmentSubprocessHandle, stream: 'stdout' | 'stderr'): string {
  try {
    return handle.collected?.[stream]?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

function parseDownloadOutput(stdout: string): { savedPath?: string; sizeBytes?: number } {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout) as unknown
  } catch {
    const lastLine = stdout.trim().split('\n').filter(line => line.trim() !== '').at(-1)
    if (lastLine === undefined) {
      throw new ControllerFeishuAttachmentError('download', 'lark-cli im +messages-resources-download returned no output')
    }
    try {
      parsed = JSON.parse(lastLine) as unknown
    } catch {
      throw new ControllerFeishuAttachmentError(
        'download',
        'lark-cli im +messages-resources-download returned output that is not JSON',
      )
    }
  }
  if (!isRecord(parsed)) {
    throw new ControllerFeishuAttachmentError('download', 'lark-cli im +messages-resources-download returned no JSON object')
  }
  if (parsed.ok === false) {
    const message = firstString(parsed.msg) ?? firstString(parsed.message) ?? 'ok=false'
    throw new ControllerFeishuAttachmentError(
      isPermissionFailure(message) ? 'permission' : 'download',
      `lark-cli im +messages-resources-download failed: ${message}`,
    )
  }
  const data = isRecord(parsed.data) ? parsed.data : parsed
  const savedPath = firstString(data.saved_path) ?? firstString(data.path)
  const sizeBytes = typeof data.size_bytes === 'number' && Number.isFinite(data.size_bytes)
    ? data.size_bytes
    : undefined
  return {
    ...(savedPath === undefined ? {} : { savedPath }),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  }
}

function isPermissionFailure(detail: string): boolean {
  return /permission|not authorized|unauthori[sz]ed|forbidden|missing scope|access denied|权限|403/iu.test(detail)
}

function isInside(directory: string, candidate: string): boolean {
  const rel = relative(resolve(directory), resolve(candidate))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/* -------------------------------------------------------------------------- */
/* DSH attachment host                                                         */
/* -------------------------------------------------------------------------- */

/** One attachment already staged in a Session's upload scope. */
export interface ControllerFeishuStagedAttachment {
  readonly receiptId: string
}

/**
 * The DSH attachment operations the channel needs.  The Host implements this
 * with the real `fileUploads` service; the channel receives the DSH receipt,
 * which `sessionController.prompt` turns into a native image / file block.
 */
export interface ControllerFeishuAttachmentHost {
  /** Persist one downloaded file for the Session and stage its receipt. */
  uploadFile(input: {
    readonly sessionId: string
    readonly name?: string
    readonly data: Uint8Array
    readonly signal?: AbortSignal
  }): Promise<ControllerFeishuStagedAttachment>
  /** Persist one downloaded image for the Session and stage its receipt. */
  uploadImage(input: {
    readonly sessionId: string
    readonly name?: string
    readonly data: Uint8Array
    readonly mediaType: ControllerFeishuImageMediaType
    readonly signal?: AbortSignal
  }): Promise<ControllerFeishuStagedAttachment>
}

/** The subset of the Host `fileUploads` service used to stage attachments. */
export interface ControllerFeishuFileUploadsLike {
  uploadStream(request: {
    readonly sessionId: string
    readonly data: AsyncIterable<Uint8Array>
    readonly name?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly receiptId?: unknown }>
  uploadImageStream(request: {
    readonly sessionId: string
    readonly data: AsyncIterable<Uint8Array>
    readonly mediaType: string
    readonly name?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly receiptId?: unknown }>
}

function singleChunk(data: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield data
  })()
}

/** Adapt the Host `fileUploads` service to the channel's attachment host. */
export function controllerFeishuAttachmentHostFromFileUploads(
  fileUploads: unknown,
): ControllerFeishuAttachmentHost | undefined {
  if ((typeof fileUploads !== 'object' && typeof fileUploads !== 'function') || fileUploads === null) return undefined
  const candidate = fileUploads as Partial<ControllerFeishuFileUploadsLike>
  if (typeof candidate.uploadStream !== 'function' || typeof candidate.uploadImageStream !== 'function') return undefined
  const uploads = fileUploads as ControllerFeishuFileUploadsLike
  const receiptIdOf = (value: unknown): string => {
    const id = isRecord(value) ? value.receiptId : undefined
    if (typeof id !== 'string' || id.trim() === '') {
      throw new ControllerFeishuAttachmentError('storage', 'the Host attachment service returned no upload receipt')
    }
    return id
  }
  return {
    async uploadFile(input) {
      const value = await uploads.uploadStream({
        sessionId: input.sessionId,
        data: singleChunk(input.data),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return { receiptId: receiptIdOf(value) }
    },
    async uploadImage(input) {
      const value = await uploads.uploadImageStream({
        sessionId: input.sessionId,
        data: singleChunk(input.data),
        mediaType: input.mediaType,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return { receiptId: receiptIdOf(value) }
    },
  }
}

/**
 * Discover the Host attachment host from a Cordis context.
 *
 * The Host `subprocess` service is a Cordis Service, so its `ctx` is the
 * Host context; this is how the channel reaches `ctx.get('fileUploads')`
 * without changing the plugin entry wiring.
 */
export function controllerFeishuAttachmentHostFromContext(context: unknown): ControllerFeishuAttachmentHost | undefined {
  if (!isRecord(context) || typeof context.get !== 'function') return undefined
  let value: unknown
  try {
    value = (context.get as (name: string) => unknown)('fileUploads')
  } catch {
    return undefined
  }
  return controllerFeishuAttachmentHostFromFileUploads(value)
}

/** Discover the Host attachment host from the Host `subprocess` service. */
export function controllerFeishuAttachmentHostFromSubprocess(
  subprocess: unknown,
): ControllerFeishuAttachmentHost | undefined {
  if (!isRecord(subprocess)) return undefined
  return controllerFeishuAttachmentHostFromContext(subprocess.ctx)
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function nonEmptyText(value: unknown): string | undefined {
  return firstString(value)
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
