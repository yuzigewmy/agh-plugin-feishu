import { FeishuError } from './errors.js'
import type {
  Credentials, Domain, Gateway, GroupQuestionContextSource, HistoryMessage, HistoryQuery, Media, OutboundFile, ReplyTarget,
} from './contracts.js'
import { sdkSocket, type Socket, type SocketFactory } from './sdk-socket.js'
// Feishu documents 10015 as a wrong App Secret. Classify it only at the tenant token endpoint.
export const WRONG_APP_SECRET = 10015
const origins = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' } as const
const imageTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/tiff', 'image/bmp',
  'image/x-icon', 'image/vnd.microsoft.icon', 'image/heic',
])
const maxImageBytes = 10_000_000
const maxFileBytes = 30_000_000
const groupContextPageSize = 30
export class RealGateway implements Gateway {
  ready = false
  private socket: Socket | undefined
  private abort = new AbortController()
  private version = 0
  private credentials: Credentials | undefined
  private domain: Domain = 'feishu'
  private token: { value: string; expires: number } | undefined
  private tokenRequest: Promise<string> | undefined
  private removeAbort: (() => void) | undefined
  private onInvalidAppSecret?: () => void
  private rejectStart: ((error: Error) => void) | undefined
  constructor(private options: { fetchImpl?: typeof fetch; socketFactory?: SocketFactory } = {}) {}
  async start(
    credentials: Credentials,
    domain: Domain,
    onMessage: (raw: unknown) => Promise<void>,
    signal: AbortSignal,
    onCardAction: (raw: unknown) => Promise<void>,
    onInvalidAppSecret?: () => void,
  ) {
    return this.openSocket(
      { credentials, domain, onMessage, signal, onCardAction, onInvalidAppSecret },
      () => this.readBot(),
    )
  }
  async startPairing(
    credentials: Credentials,
    domain: Domain,
    onMessage: (raw: unknown) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    await this.openSocket(
      { credentials, domain, onMessage, signal, onCardAction: async () => {} },
      async () => {},
    )
  }
  async pairingBot() {
    return this.readBot(true)
  }
  async isInternalGroup(chatId: string, signal: AbortSignal, requireUnrestricted = false): Promise<boolean> {
    const response = await this.json(
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`,
      'GET', undefined, true, signal,
    )
    const chat = response.data as {
      external?: unknown
      chat_mode?: unknown
      chat_status?: unknown
      restricted_mode_setting?: { status?: boolean }
    } | undefined
    return chat?.external === false &&
      (chat.chat_mode === 'group' || chat.chat_mode === 'topic') &&
      (chat.chat_status === undefined || chat.chat_status === 'normal') &&
      (!requireUnrestricted || chat.restricted_mode_setting?.status !== true)
  }
  async readGroupQuestionContext(source: GroupQuestionContextSource, signal: AbortSignal): Promise<string[]> {
    const end = Date.parse(source.at)
    if (!Number.isFinite(end) || !await this.isInternalGroup(source.chatId, signal, true)) return []
    const seen = new Set([source.messageId, source.quotedMessageId])
    const cursors = new Set<string>()
    const texts: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.listMessagePage({
        chatId: source.chatId, threadId: source.threadId, order: 'desc', pageSize: groupContextPageSize,
        end: Math.ceil(end / 1000), cursor,
      }, signal)
      for (const item of page.items) {
        if (!item || typeof item.message_id !== 'string' || !item.message_id || seen.has(item.message_id) ||
          item.chat_id !== source.chatId || (item.thread_id || undefined) !== source.threadId ||
          (item.deleted !== undefined && item.deleted !== false) || item.msg_type !== 'text') continue
        const created = Number(item.create_time)
        if (!Number.isSafeInteger(created) || created <= 0 || created >= end ||
          typeof item.body?.content !== 'string') continue
        let content: { text?: unknown } | null
        try { content = JSON.parse(item.body.content) } catch { continue }
        if (typeof content?.text !== 'string') continue
        const text = content.text.trim().slice(0, 500)
        if (!text) continue
        seen.add(item.message_id)
        texts.push(text)
        if (texts.length >= 10) return texts.reverse()
      }
      cursor = page.cursor
      if (!cursor || cursors.has(cursor)) break
      cursors.add(cursor)
    } while (!signal.aborted)
    return texts.reverse()
  }
  async listMessagePage({ chatId, threadId, order, pageSize, start, end, cursor }: HistoryQuery, signal: AbortSignal) {
    const query = new URLSearchParams({
      container_id_type: threadId ? 'thread' : 'chat',
      container_id: threadId ?? chatId,
      page_size: String(pageSize),
      sort_type: order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
    })
    if (!threadId && start !== undefined) query.set('start_time', String(start))
    if (!threadId && end !== undefined) query.set('end_time', String(end))
    if (cursor) query.set('page_token', cursor)
    const result = await this.json('/open-apis/im/v1/messages?' + query, 'GET', undefined, true, signal)
    const data = result.data as { items?: HistoryMessage[]; has_more?: boolean; page_token?: string } | undefined
    if (!data || (data.has_more && !data.page_token)) throw new FeishuError('RESPONSE')
    return { items: data.items ?? [], ...(data.has_more ? { cursor: data.page_token } : {}) }
  }
  async appCreator(): Promise<string> {
    const appId = this.credentials?.appId
    if (!appId) throw new FeishuError('CANCELLED')
    const result = await this.json(
      `/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=en_us&user_id_type=open_id`,
      'GET',
    )
    const app = (result.data as {
      app?: { app_id?: unknown; creator_id?: unknown; online_version_id?: unknown }
    } | undefined)?.app
    if (app?.app_id !== appId || typeof app.creator_id !== 'string' ||
      typeof app.online_version_id !== 'string' || !app.online_version_id)
      throw new FeishuError('APP_CREATOR')
    return app.creator_id
  }
  private async readBot(requireActive = false) {
    const result = await this.json('/open-apis/bot/v3/info', 'GET')
    const bot = result.bot as { open_id?: unknown; app_name?: unknown; activate_status?: unknown } | undefined
    if (typeof bot?.open_id !== 'string' || !bot.open_id.length || (requireActive && bot.activate_status !== 2))
      throw new FeishuError('BOT_ID')
    const botName = typeof bot.app_name === 'string'
      ? bot.app_name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
      : ''
    return { botId: bot.open_id, ...(botName ? { botName } : {}) }
  }
  private async openSocket<T>(
    options: {
      credentials: Credentials
      domain: Domain
      onMessage: (raw: unknown) => Promise<void>
      signal: AbortSignal
      onCardAction: (raw: unknown) => Promise<void>
      onInvalidAppSecret?: () => void
    },
    beforeSocket: () => Promise<T>,
  ): Promise<T> {
    const { credentials, domain, onMessage, signal, onCardAction, onInvalidAppSecret } = options
    await this.stop()
    signal.throwIfAborted()
    this.abort = new AbortController()
    this.domain = domain
    this.credentials = { ...credentials }
    this.onInvalidAppSecret = onInvalidAppSecret
    const version = this.version
    const cancel = () => {
      void this.stop()
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.removeAbort = () => signal.removeEventListener('abort', cancel)
    try {
      const prepared = await beforeSocket()
      if (version !== this.version) throw new FeishuError('CANCELLED')
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = () => {
          if (timer) clearTimeout(timer)
          if (this.rejectStart === cancelStart) this.rejectStart = undefined
        }
        const cancelStart = (error: Error) => {
          finish()
          reject(error)
        }
        const fail = () => {
          if (version !== this.version) return
          this.ready = false
          cancelStart(new FeishuError('CONNECT'))
        }
        timer = setTimeout(() => cancelStart(new FeishuError('CONNECT_TIMEOUT')), 25000)
        this.rejectStart = cancelStart
        try {
          this.socket = (this.options.socketFactory ?? sdkSocket)({
            credentials,
            domain,
            onReady: () => {
              if (version !== this.version) return
              this.ready = true
              finish()
              resolve()
            },
            onError: fail,
            onReconnecting: () => {
              if (version === this.version) this.ready = false
            },
            onReconnected: () => {
              if (version === this.version) this.ready = true
            },
          })
          void this.socket
            .start(
              (raw) => {
                if (version === this.version && !this.abort.signal.aborted) return onMessage(raw)
                return Promise.resolve()
              },
              (raw) => {
                if (version === this.version && !this.abort.signal.aborted) return onCardAction(raw)
                return Promise.resolve()
              },
            )
            .catch(fail)
        } catch {
          fail()
        }
      })
      if (version !== this.version || signal.aborted) throw new FeishuError('CANCELLED')
      return prepared
    } catch (error) {
      if (version === this.version) await this.stop()
      throw error instanceof FeishuError ? error : new FeishuError('CONNECT')
    }
  }
  async stop() {
    this.version++
    this.ready = false
    this.abort.abort()
    this.removeAbort?.()
    this.removeAbort = undefined
    this.rejectStart?.(new FeishuError('CANCELLED'))
    this.rejectStart = undefined
    const socket = this.socket
    this.socket = undefined
    this.credentials = undefined
    this.onInvalidAppSecret = undefined
    this.token = undefined
    this.tokenRequest = undefined
    socket?.close()
  }
  private async request(path: string, method: string, body: unknown, auth: boolean, caller?: AbortSignal): Promise<Response> {
    const version = this.version,
      domain = this.domain,
      signal = caller ? AbortSignal.any([caller, this.abort.signal]) : this.abort.signal
    signal.throwIfAborted()
    const headers: Record<string, string> = {}
    const form = body instanceof FormData ? body : undefined
    if (body !== undefined && !form) headers['content-type'] = 'application/json'
    if (auth) headers.authorization = 'Bearer ' + (await this.accessToken())
    if (version !== this.version || signal.aborted) throw new FeishuError('CANCELLED')
    try {
      const response = await (this.options.fetchImpl ?? fetch)(origins[domain] + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: form ?? JSON.stringify(body) }),
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw new FeishuError('REDIRECT', response.status)
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new FeishuError('HTTP', response.status)
      }
      return response
    } catch (error) {
      if (error instanceof FeishuError) throw error
      throw new FeishuError(signal.aborted ? 'CANCELLED' : 'NETWORK')
    }
  }
  private async bytes(response: Response, limit: number): Promise<Uint8Array> {
    const size = Number(response.headers.get('content-length'))
    if (size > limit) {
      await response.body?.cancel()
      throw new FeishuError('LIMIT')
    }
    const reader = response.body?.getReader()
    if (!reader) return new Uint8Array()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      while (true) {
        this.abort.signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        length += part.value.length
        if (length > limit) throw new FeishuError('LIMIT')
        chunks.push(part.value)
      }
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error instanceof FeishuError
        ? error
        : new FeishuError(this.abort.signal.aborted ? 'CANCELLED' : 'NETWORK')
    } finally {
      reader.releaseLock()
    }
    const out = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
  private async json(
    path: string,
    method: string,
    body?: unknown,
    auth = true,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await this.request(path, method, body, auth, signal)
    let data: Record<string, unknown>
    try {
      data = JSON.parse(new TextDecoder().decode(await this.bytes(response, 512 * 1024)))
    } catch (error) {
      if (error instanceof FeishuError) throw error
      throw new FeishuError('RESPONSE')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.code !== 0)
      throw new FeishuError('API', typeof data?.code === 'number' ? data.code : undefined)
    return data
  }
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60000) return this.token.value
    if (this.tokenRequest) return this.tokenRequest
    const credentials = this.credentials
    if (!credentials) throw new FeishuError('CANCELLED')
    const version = this.version
    const pending = this.json(
      '/open-apis/auth/v3/tenant_access_token/internal',
      'POST',
      { app_id: credentials.appId, app_secret: credentials.appSecret },
      false,
    ).then((data) => {
      if (version !== this.version) throw new FeishuError('CANCELLED')
      if (typeof data.tenant_access_token !== 'string' || typeof data.expire !== 'number' || data.expire <= 0)
        throw new FeishuError('RESPONSE')
      this.token = { value: data.tenant_access_token, expires: Date.now() + data.expire * 1000 }
      return this.token.value
    }).catch((error: unknown) => {
      if (
        version === this.version &&
        error instanceof FeishuError &&
        error.reason === 'API' &&
        error.status === WRONG_APP_SECRET
      )
        this.onInvalidAppSecret?.()
      throw error
    })
    this.tokenRequest = pending
    try {
      return await pending
    } finally {
      if (this.tokenRequest === pending) this.tokenRequest = undefined
    }
  }
  async download(messageId: string, media: Media, maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new FeishuError('LIMIT')
    if (messageId === '.' || messageId === '..' || media.key === '.' || media.key === '..')
      throw new FeishuError('RESPONSE')
    const response = await this.request(
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(media.key)}?type=${media.kind}`,
      'GET',
      undefined,
      true,
    )
    if (response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel()
      throw new FeishuError('RESPONSE')
    }
    return {
      bytes: await this.bytes(response, maxBytes),
      mime: response.headers.get('content-type')?.split(';')[0]?.trim() || media.mime,
    }
  }
  send(chatId: string, markdown: string, uuid: string, reply?: ReplyTarget) {
    const content = { zh_cn: { content: [[{ tag: 'md', text: markdown }]] } }
    return this.create(chatId, 'post', content, uuid, reply)
  }
  async sendFile(chatId: string, file: OutboundFile, uuid: string, reply?: ReplyTarget, beforePost?: () => Promise<void>) {
    if (!this.ready) throw new FeishuError('NOT_CONNECTED')
    if (!file.bytes.byteLength || file.bytes.byteLength > maxFileBytes) throw new FeishuError('LIMIT')
    const version = this.version
    const mime = file.mime.toLowerCase()
    const image = imageTypes.has(mime) && file.bytes.byteLength <= maxImageBytes
    const video = mime === 'video/mp4'
    const voice = mime === 'audio/opus' || (mime === 'audio/ogg' && /\.opus$/i.test(file.name))
    const form = new FormData()
    const blob = new Blob([Uint8Array.from(file.bytes)], { type: mime })
    if (image) {
      form.set('image_type', 'message')
      form.set('image', blob, file.name)
    } else {
      form.set('file_type', video ? 'mp4' : voice ? 'opus' : 'stream')
      form.set('file_name', file.name)
      form.set('file', blob, file.name)
    }
    const keyField = image ? 'image_key' : 'file_key'
    const result = await this.json(image ? '/open-apis/im/v1/images' : '/open-apis/im/v1/files', 'POST', form)
    if (version !== this.version) throw new FeishuError('CANCELLED')
    const key = (result.data as Record<string, unknown> | undefined)?.[keyField]
    if (typeof key !== 'string' || !key) throw new FeishuError('RESPONSE')
    await beforePost?.()
    if (version !== this.version) throw new FeishuError('CANCELLED')
    return this.create(chatId, image ? 'image' : video ? 'media' : voice ? 'audio' : 'file', { [keyField]: key }, uuid, reply)
  }
  sendCard(chatId: string, card: Record<string, unknown>, uuid: string, reply?: ReplyTarget) {
    return this.create(chatId, 'interactive', card, uuid, reply)
  }
  async updateText(messageId: string, markdown: string) {
    if (!this.ready) throw new FeishuError('NOT_CONNECTED')
    if (!messageId || messageId === '.' || messageId === '..') throw new FeishuError('RESPONSE')
    await this.json(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, 'PUT', {
      msg_type: 'post', content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: markdown }]] } }),
    })
  }
  async updateCard(messageId: string, card: Record<string, unknown>) {
    if (!this.ready) throw new FeishuError('NOT_CONNECTED')
    if (!messageId || messageId === '.' || messageId === '..') throw new FeishuError('RESPONSE')
    await this.json(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, 'PATCH', {
      content: JSON.stringify(card),
    })
  }
  private async create(
    chatId: string,
    type: 'post' | 'interactive' | 'image' | 'media' | 'audio' | 'file',
    content: unknown,
    uuid: string,
    reply?: ReplyTarget,
  ) {
    if (!this.ready) throw new FeishuError('NOT_CONNECTED')
    const path = reply
      ? `/open-apis/im/v1/messages/${encodeURIComponent(reply.messageId)}/reply`
      : '/open-apis/im/v1/messages?receive_id_type=chat_id'
    const result = await this.json(path, 'POST', {
      ...(reply ? (reply.inThread ? { reply_in_thread: true } : {}) : { receive_id: chatId }),
      msg_type: type,
      content: JSON.stringify(content),
      uuid,
    })
    const data = result.data as { message_id?: unknown } | undefined
    if (typeof data?.message_id !== 'string' || !data.message_id) throw new FeishuError('SEND_UNCERTAIN')
    return data.message_id
  }
}
