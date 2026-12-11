import { createHash, randomUUID } from 'node:crypto'
import type {
  ChannelAdapter,
  ChannelManifest,
  ChannelEvent,
  CardActionEvent,
  MessageEvent,
  ConnectOptions,
  InboundIntent,
  ChannelCredential,
  ChannelMessage,
  ChatTarget,
  MessageRef,
  ApprovalView,
  RenderContext,
  Block,
  CardBlock,
  SlotActionIntent,
  ChannelSurfaceBlock,
  ChannelSurfaceAction,
} from '@agnes/plugin-runtime/channel-contract'
import { sessionKeyFor } from '@agnes/plugin-runtime/channel-contract'
import type { ContentBlock, UINode } from '@agnes/protocol'
import type { Domain, Gateway, HistoryQuery, ReplyTarget } from './contracts.js'
import { MAX_MEDIA_BYTES, MAX_MEDIA_COUNT, normalize, normalizeCardAction, normalizeHistoryMessage, segment } from './events.js'
import { FeishuError, mediaFailure } from './errors.js'
import { neutralizeMarkdown } from './markdown.js'
import { isFeishuPairingText, scopedAccountId, scopedPeer } from './pairing.js'
type ChatKind = ChannelEvent['chat']['type']
type GroupQuestionProof = {
  userId: string
  at: string
  quotedMessageId?: string
  usedContext?: true
  artifactRequest?: string
}
export class FeishuAdapter implements ChannelAdapter {
  private epoch = 0
  private connected = false
  private appId = ''
  private accountId = ''
  private botId = ''
  private botName?: string
  private peer: ReturnType<typeof scopedPeer>
  private options: ConnectOptions | undefined
  private abort = new AbortController()
  private tail: Promise<void> = Promise.resolve()
  private queued = 0
  private connecting: ReturnType<Gateway['start']> | undefined
  private chats = new Map<string, ChatKind>()
  private replyTargets = new Map<string, { id: string; threadId?: string; groupQuestion?: GroupQuestionProof }>()
  constructor(
    readonly manifest: ChannelManifest,
    private gateway: Gateway,
    private domain: Domain = 'feishu',
  ) {}
  async connect(options: ConnectOptions) {
    await this.disconnect()
    options.signal.throwIfAborted()
    const { appId, appSecret } = options.credentials
    if (
      typeof appId !== 'string' ||
      !appId ||
      appId.length > 256 ||
      typeof appSecret !== 'string' ||
      !appSecret ||
      appSecret.length > 4096
    )
      throw new FeishuError('CREDENTIALS')
    const peer = scopedPeer(options.credentials)
    this.peer = peer
    this.appId = appId
    this.accountId = peer ? scopedAccountId(appId, peer) : appId
    this.options = options
    this.abort = new AbortController()
    const epoch = this.epoch
    const abort = () => {
      void this.disconnect().catch(() => {})
    }
    options.signal.addEventListener('abort', abort, { once: true })
    this.removeAbort = () => options.signal.removeEventListener('abort', abort)
    try {
      this.connecting = this.gateway.start(
        { appId, appSecret },
        peer?.region ?? this.domain,
        (raw) => this.receive(raw, epoch, (value) => this.deliver(value, epoch)),
        this.abort.signal,
        (raw) => this.receive(raw, epoch, (value) => this.deliverCardAction(value, epoch)),
        peer
          ? () => {
              if (epoch === this.epoch)
                options.onStateChange?.({ status: 'auth-expired', code: 'invalid-app-secret' })
            }
          : undefined,
      )
      const info = await this.connecting
      if (epoch !== this.epoch || options.signal.aborted) throw new FeishuError('CANCELLED')
      this.botId = info.botId
      this.botName = info.botName
      this.connected = true
      if (peer) this.confirm(peer.ownerChatId, 'dm')
      options.onStateChange?.({
        status: 'connected',
        accountId: this.accountId,
        ...(info.botName ? { displayName: info.botName } : {}),
      })
    } catch (error) {
      if (epoch === this.epoch) await this.disconnect()
      throw error
    }
  }
  private removeAbort: (() => void) | undefined
  async disconnect() {
    this.epoch++
    this.connected = false
    this.abort.abort()
    this.removeAbort?.()
    this.removeAbort = undefined
    this.options = undefined
    this.appId = ''
    this.accountId = ''
    this.botId = ''
    this.botName = undefined
    this.peer = undefined
    this.chats.clear()
    this.replyTargets.clear()
    await this.gateway.stop()
    await this.tail
    this.connecting = undefined
    // Downloads are cancelled and drained before retirement is confirmed.
  }
  private receive(raw: unknown, epoch: number, process: (raw: unknown) => Promise<void>): Promise<void> {
    if (epoch !== this.epoch) return Promise.resolve()
    if (this.queued >= 64) throw new FeishuError('QUEUE_LIMIT')
    this.queued++
    const current = this.tail
      .catch(() => {})
      .then(async () => {
        try {
          await this.connecting
        } catch {
          return
        }
        await process(raw)
      })
      .finally(() => {
        this.queued--
      })
    this.tail = current.catch(() => {
      this.options?.log.warn('Feishu inbound processing failed')
    })
    return current
  }
  private async deliver(raw: unknown, epoch: number) {
    if (epoch !== this.epoch || !this.options || !this.connected) return
    let incoming: ReturnType<typeof normalize>
    try {
      incoming = normalize(raw, this.accountId, this.botId)
    } catch {
      this.options.log.warn('Feishu invalid inbound event')
      return
    }
    if (!incoming) return
    const { event, media } = incoming
    if (isFeishuPairingText(event.text) || event.messageId === this.peer?.pairingMessageId) return
    if (this.peer) {
      if (event.chat.type === 'group') {
        if (!this.options.receiveGroupQuestions || !event.mentions.bot || media.length) return
        event.groupQuestion = true
      } else if (
        event.chat.type !== 'dm' ||
        event.chat.id !== this.peer.ownerChatId ||
        event.sender.userId !== this.peer.ownerOpenId
      ) return
    }
    const failed: string[] = []
    let remaining = MAX_MEDIA_BYTES
    for (const resource of media.slice(0, MAX_MEDIA_COUNT)) {
      try {
        if (remaining <= 0) throw new FeishuError('LIMIT')
        const downloaded = await this.gateway.download(event.messageId, resource, remaining)
        if (epoch !== this.epoch) return
        if (!(downloaded.bytes instanceof Uint8Array) || downloaded.bytes.length > remaining)
          throw new FeishuError('LIMIT')
        remaining -= downloaded.bytes.length
        event.attachments.push({
          name: resource.name,
          mime: downloaded.mime,
          bytes: downloaded.bytes,
          sizeBytes: downloaded.bytes.length,
        })
      } catch (error) {
        if (epoch !== this.epoch) return
        failed.push(JSON.stringify(resource.name) + '：' + mediaFailure(error))
      }
    }
    if (media.length > MAX_MEDIA_COUNT) failed.push('附件超过 50 个')
    if (failed.length)
      event.text += '\n[飞书附件未能同步：' + failed.join('；') + '。请检查应用权限、网络或文件大小后重发。]'
    if (epoch !== this.epoch || !this.options) return
    const receivedQuestion = this.replyTargets.get(event.messageId)?.groupQuestion
    if (receivedQuestion && !this.groupQuestionSource(event)) return
    this.confirm(event.chat.id, event.chat.type)
    const { id, threadId } = event.chat
    this.rememberReplyTarget(event.messageId, {
      id,
      ...(threadId ? { threadId } : {}),
      ...(event.groupQuestion ? { groupQuestion: receivedQuestion ?? {
        userId: event.sender.userId, at: event.at, quotedMessageId: event.quotedMessageId,
        artifactRequest: this.groupArtifactRequest(event),
      } } : {}),
    })
    this.options.onEvent(event)
  }
  private rememberReplyTarget(messageId: string, target: { id: string; threadId?: string; groupQuestion?: GroupQuestionProof }) {
    if (this.replyTargets.size >= 1024 && !this.replyTargets.has(messageId))
      this.replyTargets.delete(this.replyTargets.keys().next().value!)
    this.replyTargets.set(messageId, target)
  }
  private confirm(chatId: string, type: ChatKind) {
    if (this.chats.size >= 1024 && !this.chats.has(chatId)) this.chats.delete(this.chats.keys().next().value!)
    this.chats.set(chatId, type)
  }
  private async deliverCardAction(raw: unknown, epoch: number) {
    if (epoch !== this.epoch || !this.options || !this.connected) return
    let click: ReturnType<typeof normalizeCardAction>
    try {
      click = normalizeCardAction(raw)
    } catch {
      this.options.log.warn('Feishu invalid card callback')
      return
    }
    if (!click) return
    if (click.appId && click.appId !== this.appId) return
    if (this.peer && (click.chatId !== this.peer.ownerChatId || click.userId !== this.peer.ownerOpenId)) return
    // A click answers only in the chat its card was sent to: a forwarded card must not act for another chat.
    if (click.cardChatId !== click.chatId) {
      this.options.log.warn('Feishu card callback from a chat other than the card chat')
      return
    }
    const type = this.peer ? 'dm' : this.chats.get(click.chatId) ?? click.chatType
    if (!type) {
      this.options.log.warn('Feishu card callback from an unknown chat type')
      return
    }
    this.confirm(click.chatId, type)
    const event: CardActionEvent = {
      kind: 'cardAction',
      eventId: click.eventId,
      accountId: this.accountId,
      at: click.at,
      chat: { id: click.chatId, type },
      sender: { userId: click.userId, raw: {} },
      cardBizId: click.messageId,
      value: click.value,
      ...(click.formValues ? { formValues: click.formValues } : {}),
    }
    if (this.onApprovalAction(event) && !this.replyTargets.has(click.messageId))
      this.rememberReplyTarget(click.messageId, { id: click.chatId })
    this.options.onEvent(event)
  }
  async listChats() {
    return {
      chats: this.connected && this.gateway.ready && this.peer
        ? [{
            id: this.peer.ownerChatId,
            routeId: segment(this.peer.ownerChatId),
            chatType: 'dm' as const,
            ...(this.botName ? { name: this.botName } : {}),
          }]
        : [],
    }
  }
  async listHistory(chatId: string, { start, end, cursor }: { start: string; end: string; cursor?: string }) {
    const startMs = Date.parse(start), endMs = Date.parse(end)
    return this.readGroupPage({
      chatId, order: 'asc', pageSize: 50, cursor,
      start: Math.floor(startMs / 1000), end: Math.floor(endMs / 1000) + 1,
    }, startMs, endMs)
  }
  async listThread(chatId: string, threadId: string, opts: { cursor?: string; order: 'asc' | 'desc'; pageSize: number }) {
    return this.readGroupPage({ chatId, threadId, ...opts })
  }
  private async readGroupPage(query: HistoryQuery, startMs = -Infinity, endMs = Infinity) {
    const signal = this.abort.signal
    if (!this.connected || !this.gateway.ready || this.peer || this.chats.get(query.chatId) !== 'group' ||
      !await this.gateway.isInternalGroup(query.chatId, signal, true))
      throw new FeishuError('TARGET_UNCONFIRMED')
    const page = await this.gateway.listMessagePage(query, signal)
    signal.throwIfAborted()
    const events = page.items.filter((item) => {
      const at = Number(item.create_time)
      return item.chat_id === query.chatId && (!query.threadId || item.thread_id === query.threadId) &&
        !item.deleted && at >= startMs && at <= endMs
    }).map((item) => normalizeHistoryMessage(item, this.accountId, this.botId))
    return { events, ...(page.cursor ? { cursor: page.cursor } : {}) }
  }
  toSession(event: ChannelEvent, context: { tenant: string; agent: string }): InboundIntent | null {
    if (event.kind !== 'message') return null
    const content: ContentBlock[] = event.text.trim() ? [{ type: 'text', text: event.text.trim() }] : []
    for (const attachment of event.attachments) {
      if (!attachment.bytes || attachment.bytes.length > MAX_MEDIA_BYTES) continue
      const bytes = attachment.bytes,
        data = Buffer.from(bytes).toString('base64')
      const mime =
        bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n)
          ? 'image/png'
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            ? 'image/jpeg'
            : undefined
      if (mime) content.push({ type: 'image', data, mimeType: mime })
      else
        content.push({
          type: 'file',
          data,
          name: attachment.name,
          mimeType: /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(attachment.mime)
            ? attachment.mime
            : 'application/octet-stream',
        })
    }
    if (!content.length) return null
    const command = event.attachments.length === 0 && event.chat.type === 'dm'
      ? /^\/(help|status|new|cancel|preset)(?:\s+(.*))?$/.exec(event.text.trim())
      : null
    return {
      sessionKey: sessionKeyFor({
        ...context,
        channel: this.manifest.id,
        chat: { ...event.chat, id: segment(event.chat.id) },
      }),
      credential: this.credentialOf(event),
      eventId: event.eventId,
      messageId: event.messageId,
      content,
      kind: command ? 'command' : 'message',
      ...(command ? { command: { name: command[1]!, args: (command[2] ?? '').split(/\s+/).filter(Boolean) } } : {}),
    }
  }
  resolveScope(event: ChannelEvent) {
    return { scope: event.chat.id, isDirectMessage: event.chat.type === 'dm' }
  }
  private groupArtifactRequest(event: MessageEvent): string | undefined {
    if (event.sender.userId === this.peer?.ownerOpenId && /^\/deliver(?:\s|$)/u.test(event.text))
      return createHash('sha256').update(event.text).digest('hex')
  }
  private groupQuestionSource(event: MessageEvent): GroupQuestionProof | undefined {
    const received = this.replyTargets.get(event.messageId)
    const source = received?.groupQuestion
    if (
      !this.peer || !this.connected || !this.options?.receiveGroupQuestions ||
      !source || event.groupQuestion !== true || event.chat.type !== 'group' ||
      received.id !== event.chat.id || received.threadId !== event.chat.threadId ||
      event.accountId !== this.accountId || source.userId !== event.sender.userId ||
      source.at !== event.at || source.quotedMessageId !== event.quotedMessageId ||
      source.artifactRequest !== this.groupArtifactRequest(event)
    ) return
    return source
  }
  async verifyGroupQuestion(event: MessageEvent, signal: AbortSignal): Promise<boolean> {
    const source = this.groupQuestionSource(event)
    if (!source) return false
    const epoch = this.epoch
    const verified = await this.gateway.isInternalGroup(event.chat.id, signal, Boolean(source.artifactRequest))
    return verified && epoch === this.epoch && !signal.aborted
  }
  async readGroupQuestionContext(event: MessageEvent, signal: AbortSignal): Promise<string[]> {
    const source = this.groupQuestionSource(event)
    if (!source) return []
    const deadline = AbortSignal.any([signal, this.abort.signal, AbortSignal.timeout(1500)])
    if (deadline.aborted) return []
    const result = await new Promise<string[]>((resolve) => {
      const finish = (texts: string[]) => {
        deadline.removeEventListener('abort', skip)
        resolve(texts)
      }
      const skip = () => finish([])
      deadline.addEventListener('abort', skip, { once: true })
      void this.gateway.readGroupQuestionContext({
        chatId: event.chat.id, threadId: event.chat.threadId, messageId: event.messageId,
        quotedMessageId: source.quotedMessageId, at: source.at,
      }, deadline).then(finish, skip)
    })
    if (deadline.aborted || this.groupQuestionSource(event) !== source) return []
    if (result.length) source.usedContext = true
    return result
  }
  credentialOf(event: ChannelEvent): ChannelCredential {
    return {
      kind: 'channel',
      channel: this.manifest.id,
      accountId: event.accountId,
      userId: event.sender.userId,
      chatId: event.chat.id,
      chatType: event.chat.type,
      raw: {},
    }
  }
  capabilities() {
    return { ...this.manifest.capabilities, read: { chats: true, ...(!this.peer ? { history: true, threads: true } : {}) } }
  }
  render(node: UINode, _context: RenderContext): ChannelMessage | null {
    if (node.kind === 'assistant') return { blocks: [{ kind: 'text', markdown: node.text }] }
    if (node.kind === 'artifact')
      return { blocks: [{ kind: 'text', markdown: `附件：${node.name}（请在 AGH 中查看）` }] }
    return null
  }
  renderApproval(request: ApprovalView, decisionKey?: string): ChannelMessage {
    return { blocks: [{ kind: 'approval', title: '需要审批', ...request, ...(decisionKey ? { decisionKey } : {}) }] }
  }
  onApprovalAction(event: ChannelEvent) {
    if (event.kind !== 'cardAction' || !event.value.startsWith('approval:')) return null
    try {
      const value = JSON.parse(event.value.slice(9)) as { d?: unknown; r?: unknown; v?: unknown }
      if (!['allowed-once', 'allowed-session', 'rejected'].includes(String(value.v))) return null
      const verdict = value.v as 'allowed-once' | 'allowed-session' | 'rejected'
      const approverCredential = this.credentialOf(event)
      if (typeof value.d === 'string' && value.d.length > 0 && value.d.length <= 512)
        return { decisionKey: value.d, verdict, approverCredential }
      if (typeof value.r === 'number' && Number.isSafeInteger(value.r) && value.r > 0)
        return { requestSeq: value.r, verdict, approverCredential }
    } catch {}
    return null
  }
  onSurfaceAction(event: ChannelEvent): ChannelSurfaceAction | null {
    if (event.kind !== 'cardAction' || !event.value.startsWith('surface:') || !event.formValues) return null
    try {
      const meta = JSON.parse(event.value.slice(8)) as { s: unknown; u: unknown; r: unknown; a: unknown; f: unknown }
      if (typeof meta.s !== 'string' || !meta.s || typeof meta.u !== 'string' || !meta.u ||
          typeof meta.a !== 'string' || !meta.a || typeof meta.r !== 'number' || !Number.isSafeInteger(meta.r) || meta.r < 1 ||
          !Array.isArray(meta.f) || meta.f.length > 64) return null
      const input: ChannelSurfaceAction['input'] = Object.create(null)
      const selection: ChannelSurfaceAction['selection'] = Object.create(null)
      for (const [i, entry] of meta.f.entries()) {
        if (!Array.isArray(entry) || entry.length !== 5 || typeof entry[0] !== 'string' || !entry[0] ||
            (entry[1] !== 'input' && entry[1] !== 'selection') || (entry[2] !== null && (typeof entry[2] !== 'string' || !entry[2])) ||
            typeof entry[3] !== 'boolean' || !['text', 'single', 'multi'].includes(entry[4])) return null
        let value = event.formValues[`f${i}`]
        if (entry[3]) {
          const custom = event.formValues[`x${i}`]
          if (custom !== undefined && typeof custom !== 'string') return null
          const additional = custom?.trim()
          if (additional) {
            if (entry[4] === 'multi') {
              if (value !== undefined && !Array.isArray(value)) return null
              value = [...new Set([...(value ?? []), ...additional.split(/\r?\n/u).map((part) => part.trim()).filter(Boolean)])]
              if (value.length > 100) return null
            } else value = additional
          }
        }
        if (value === undefined) continue
        if (entry[1] === 'selection') selection[entry[0]] = Array.isArray(value) ? value : [value]
        else if (entry[2]) {
          const key = entry[2] as string
          const existing = input[key]
          if (existing !== undefined && (!existing || typeof existing !== 'object' || Array.isArray(existing))) return null
          input[key] = { ...(existing ?? {}), [entry[0]]: value }
        } else input[entry[0]] = value
      }
      return { sessionId: meta.s, surfaceId: meta.u, revision: meta.r, actionId: meta.a, input, selection }
    } catch { return null }
  }
  onSlotAction(event: ChannelEvent): SlotActionIntent | null {
    if (event.kind !== 'cardAction') return null
    const match = /^slot:(\d+):(.+)$/.exec(event.value)
    const requestSeq = Number(match?.[1])
    if (!match || !Number.isSafeInteger(requestSeq) || requestSeq < 1 || match[2]!.length > 128) return null
    return { requestSeq, actionId: match[2]!, credential: this.credentialOf(event) }
  }
  async update(reference: MessageRef, message: ChannelMessage): Promise<void> {
    if (this.peer && reference.chatId !== this.peer.ownerChatId) throw new FeishuError('TARGET_UNCONFIRMED')
    const type = this.chats.get(reference.chatId) ?? reference.chatType
    if (!this.connected || !this.gateway.ready || !type || (reference.accountId && reference.accountId !== this.accountId)) throw new FeishuError('TARGET_UNCONFIRMED')
    if (!reference.messageId || (reference.cardBizId && reference.cardBizId !== reference.messageId))
      throw new FeishuError('EDIT_UNSUPPORTED')
    const block = message.blocks.length === 1 ? message.blocks[0] : undefined
    if (!reference.cardBizId) {
      if (block?.kind !== 'text' || [...block.markdown].length > 8000) throw new FeishuError('EDIT_UNSUPPORTED')
      const epoch = this.epoch
      await this.gateway.updateText(reference.messageId, neutralizeMarkdown(block.markdown))
      if (epoch !== this.epoch) throw new FeishuError('CANCELLED')
      return
    }
    const card = block?.kind === 'card' ? cardPayload(block, type, reference.chatId)
      : block?.kind === 'surface' ? surfacePayload(block, type, reference.chatId)
      : block?.kind === 'approval' ? approvalPayload(block, type, reference.chatId)
      : block?.kind === 'text' ? cardPayload({ kind: 'card', title: '', body: block.markdown }, type, reference.chatId)
      : null
    if (!card) throw new FeishuError('EDIT_UNSUPPORTED')
    if (new TextEncoder().encode(JSON.stringify(card)).length > this.manifest.limits.cardBytes) throw new FeishuError('TOO_LARGE')
    const epoch = this.epoch
    await this.gateway.updateCard(reference.messageId, card)
    if (epoch !== this.epoch) throw new FeishuError('CANCELLED')
  }
  async send(target: ChatTarget, message: ChannelMessage): Promise<MessageRef> {
    const epoch = this.epoch
    const original = message.replyTo && this.replyTargets.get(message.replyTo.messageId)
    const scopedGroup = this.peer && target.chatId !== this.peer.ownerChatId
    const artifactReply = Boolean(original?.groupQuestion?.artifactRequest)
    if (
      scopedGroup &&
      (!original?.groupQuestion || target.chatType !== 'group' ||
        !this.options?.receiveGroupQuestions || message.blocks.some((block) =>
          block.kind !== 'text' && !(artifactReply && block.kind === 'file')))
    ) throw new FeishuError('TARGET_UNCONFIRMED')
    const type = this.chats.get(target.chatId) ??
      (target.accountId === this.accountId ? target.chatType : undefined)
    if (!this.connected || !this.gateway.ready || !type || (target.accountId && target.accountId !== this.accountId))
      throw new FeishuError('TARGET_UNCONFIRMED')
    const replyTo = message.replyTo
    let reply: ReplyTarget | undefined
    if (replyTo) {
      if (
        replyTo.chatId !== target.chatId ||
        original?.id !== target.chatId ||
        original.threadId !== target.threadId ||
        (replyTo.accountId && replyTo.accountId !== this.accountId)
      )
        throw new FeishuError('TARGET_UNCONFIRMED')
      reply = { messageId: replyTo.messageId, inThread: target.threadId !== undefined }
    } else if (target.threadId !== undefined) {
      throw new FeishuError('TARGET_UNCONFIRMED')
    }
    const uninterruptedGroup = () =>
      this.gateway.isInternalGroup(target.chatId, this.abort.signal, artifactReply || original?.groupQuestion?.usedContext)
    if (scopedGroup && !await uninterruptedGroup())
      throw new FeishuError('TARGET_UNCONFIRMED')
    if (epoch !== this.epoch) throw new FeishuError('CANCELLED')
    if (message.blocks.length !== 1 && message.blocks.some((b) => b.kind === 'surface' || b.kind === 'approval'))
      throw new FeishuError('EDIT_UNSUPPORTED')
    let sequence = 0,
      last = '',
      cardId = ''
    const key = target.deliveryKey ?? randomUUID()
    const uuidOf = (part: string) =>
      createHash('sha256')
        .update(JSON.stringify([key, sequence++, part]))
        .digest('hex')
        .slice(0, 48)
    const settled = () => {
      if (epoch !== this.epoch) throw new FeishuError('CANCELLED')
    }
    let run: string[] = []
    const flush = async () => {
      const chars = [...neutralizeMarkdown(run.filter(Boolean).join('\n\n'))]
      run = []
      for (let index = 0; index < chars.length; index += 8000) {
        settled()
        const part = chars.slice(index, index + 8000).join('')
        last = await this.gateway.send(target.chatId, part, uuidOf(part), reply)
        settled()
      }
    }
    for (const block of message.blocks) {
      if (block.kind === 'file' && block.bytes?.byteLength) {
        await flush()
        settled()
        const digest = createHash('sha256').update(block.bytes).digest('hex')
        const uuid = uuidOf(JSON.stringify([block.name, block.mime, digest]))
        const verifyRecipient = scopedGroup
          ? async () => {
              if (!await uninterruptedGroup()) throw new FeishuError('TARGET_UNCONFIRMED')
              settled()
            }
          : undefined
        last = await this.gateway.sendFile(target.chatId, { ...block, bytes: block.bytes }, uuid, reply, verifyRecipient)
        settled()
        continue
      }
      if (block.kind !== 'card' && block.kind !== 'surface' && block.kind !== 'approval') {
        run.push(blockText(block))
        continue
      }
      await flush()
      const card = block.kind === 'card' ? cardPayload(block, type, target.chatId)
        : block.kind === 'surface' ? surfacePayload(block, type, target.chatId)
        : approvalPayload(block, type, target.chatId)
      if (!card) continue
      if (new TextEncoder().encode(JSON.stringify(card)).length > this.manifest.limits.cardBytes)
        throw new FeishuError('TOO_LARGE')
      settled()
      last = cardId = await this.gateway.sendCard(target.chatId, card, uuidOf(JSON.stringify(card)), reply)
      settled()
    }
    await flush()
    if (!last) throw new FeishuError('EMPTY_MESSAGE')
    return { chatId: target.chatId, messageId: cardId || last, accountId: this.accountId, ...(type === 'dm' || type === 'group' ? { chatType: type } : {}), ...(cardId ? { cardBizId: cardId } : {}) }
  }
}
function blockText(block: Exclude<Block, CardBlock | ChannelSurfaceBlock | Extract<Block, { kind: 'approval' }>>): string {
  switch (block.kind) {
    case 'text':
      return block.markdown
    case 'link':
      return block.title + ' ' + block.url
    case 'file':
      return block.name + '（请在 AGH 中查看）'
    case 'table':
      return [block.title ? `【${block.title}】` : '', block.columns.join(' | '), ...block.rows.map((row) => row.join(' | '))]
        .filter(Boolean)
        .join('\n')
  }
}
/** Same short id the platform prints for text approvals, so "同意 <id>" keeps working with card support on. */
function approvalKey(block: Extract<Block, { kind: 'approval' }>): string | undefined {
  if (block.decisionKey) {
    try {
      const id = block.decisionKey.split('/').map(decodeURIComponent)[1]
      return id?.slice(0, 6)
    } catch {
      return undefined
    }
  }
  return block.requestSeq === undefined ? undefined : `#${block.requestSeq}`
}
const BUTTON_TYPE = { primary: 'primary', danger: 'danger' } as const
/** Schema 2.0 card. Button values are `{ id, t, c }`: the action id, plus the chat type and the chat the card was sent to, so a click survives a reconnect. */
function cardPayload(block: CardBlock, chatType: ChatKind, chatId: string): Record<string, unknown> | null {
  const markdown = [block.body, ...(block.fields ?? []).map(([name, value]) => `**${name}**: ${value}`)]
    .filter(Boolean)
    .join('\n')
  const elements: unknown[] = markdown ? [{ tag: 'markdown', content: neutralizeMarkdown(markdown) }] : []
  for (const action of block.actions ?? [])
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: action.label },
      type: (action.style && BUTTON_TYPE[action.style]) ?? 'default',
      behaviors: [
        {
          type: 'callback',
          value: {
            id: block.requestSeq === undefined ? action.id : `slot:${block.requestSeq}:${action.id}`,
            t: chatType,
            c: chatId,
          },
        },
      ],
    })
  if (!block.title && !elements.length) return null
  return {
    schema: '2.0',
    config: { update_multi: true },
    ...(block.title ? { header: { title: { tag: 'plain_text', content: block.title } } } : {}),
    body: { elements },
  }
}

function approvalPayload(block: Extract<Block, { kind: 'approval' }>, chatType: ChatKind, chatId: string) {
  const choices = {
    allow_once: { label: '本次允许', verdict: 'allowed-once', style: 'primary' },
    allow_always: { label: '本会话允许', verdict: 'allowed-session', style: 'primary' },
    reject_once: { label: '本次拒绝', verdict: 'rejected', style: 'danger' },
  } as const
  const actions: NonNullable<CardBlock['actions']> = []
  for (const option of block.options) {
    if (!(option in choices)) continue
    const choice = choices[option as keyof typeof choices]
    if (!block.decisionKey && !block.requestSeq) continue
    const id = 'approval:' + JSON.stringify({ ...(block.decisionKey ? { d: block.decisionKey } : { r: block.requestSeq }), v: choice.verdict })
    if (id.length <= 512) actions.push({ id, label: choice.label, style: choice.style })
  }
  const key = approvalKey(block)
  return cardPayload({
    kind: 'card', title: block.title,
    body: [block.summary, `风险：${block.risk}`, block.expiresAt ? `截止：${block.expiresAt}` : '',
      key ? `也可回复「同意 ${key}」或「拒绝 ${key}」` : ''].filter(Boolean).join('\n'),
    actions,
  }, chatType, chatId)
}

function surfacePayload(block: ChannelSurfaceBlock, chatType: ChatKind, chatId: string): Record<string, unknown> {
  const elements: Record<string, unknown>[] = []
  if (block.body) elements.push({ tag: 'markdown', content: neutralizeMarkdown(block.body) })
  if (block.form.state === 'closed') {
    elements.push({ tag: 'markdown', content: neutralizeMarkdown(block.form.summary) })
  } else {
    const metadata = 'surface:' + JSON.stringify({ s: block.sessionId, u: block.surfaceId, r: block.revision,
      a: block.form.actionId, f: block.form.fields.map((field) => [field.name, field.binding, field.inputKey ?? null, field.kind !== 'text' && field.allowFreeText === true, field.kind]) })
    if (metadata.length <= 512 && block.form.fields.length <= 64) {
      const fields: Record<string, unknown>[] = []
      for (const [i, field] of block.form.fields.entries()) {
        const custom = field.kind !== 'text' && field.allowFreeText === true
        const common = { name: `f${i}`, required: field.required && !custom }
        if (field.kind === 'text') fields.push({ tag: 'input', ...common, label: { tag: 'plain_text', content: field.label },
          ...(field.multiline ? { input_type: 'multiline_text' } : {}),
          max_length: Math.min(Number.isInteger(field.maxLength) && field.maxLength! > 0 ? field.maxLength! : 1000, 1000) })
        else {
          if (field.options.length) fields.push({ tag: field.kind === 'single' ? 'select_static' : 'multi_select_static', ...common,
            placeholder: { tag: 'plain_text', content: field.label },
            options: field.options.map((option) => ({ text: { tag: 'plain_text', content: option.label }, value: option.value })) })
          if (custom) fields.push({ tag: 'input', name: `x${i}`, max_length: 1000, required: field.required && !field.options.length,
            label: { tag: 'plain_text', content: field.options.length ? '其他（可填写）' : field.label },
            ...(field.kind === 'multi' ? { input_type: 'multiline_text', placeholder: { tag: 'plain_text', content: '每行填写一项' } } : {}) })
        }
      }
      for (const field of block.form.fields) if (field.kind !== 'text') {
        for (const option of field.options) if (option.description)
          elements.push({ tag: 'markdown', content: neutralizeMarkdown(`${option.label}：${option.description}`) })
      }
      if (block.form.fields.some((field) => field.kind === 'text'
        ? !Number.isInteger(field.maxLength) || field.maxLength! > 1000 || field.maxLength! < 1
        : field.allowFreeText === true)) {
        elements.push({ tag: 'markdown', content: neutralizeMarkdown(`飞书输入框最多填写 1000 个字符；较长的回答请在 AGH 中填写：${block.fallbackUrl}`) })
      }
      fields.push({ tag: 'button', name: 'submit', form_action_type: 'submit', type: 'primary',
        text: { tag: 'plain_text', content: block.form.submitLabel },
        behaviors: [{ type: 'callback', value: { id: metadata, t: chatType, c: chatId } }] })
      elements.push({ tag: 'form', name: 'question', elements: fields })
    } else {
      elements.push({ tag: 'markdown', content: neutralizeMarkdown(`请在 AGH 中填写：${block.fallbackUrl}`) })
    }
  }
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: block.title } }, body: { elements } }
}
