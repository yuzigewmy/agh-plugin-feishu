export type Domain = 'feishu' | 'lark'
export type Credentials = { appId: string; appSecret: string }
export type Media = { key: string; kind: 'image' | 'file'; name: string; mime: string }
export type OutboundFile = { name: string; mime: string; bytes: Uint8Array }
export type ReplyTarget = { messageId: string; inThread: boolean }
export type GroupQuestionContextSource = {
  chatId: string
  threadId?: string
  messageId: string
  quotedMessageId?: string
  at: string
}
export type HistoryMessage = {
  message_id?: string
  chat_id?: string
  thread_id?: string
  parent_id?: string
  create_time?: string
  deleted?: boolean
  msg_type?: string
  body?: { content?: string }
  sender?: { id?: string; sender_type?: string }
  mentions?: { key: string; id: string; id_type: string }[]
}
export type HistoryQuery = {
  chatId: string
  threadId?: string
  order: 'asc' | 'desc'
  pageSize: number
  start?: number
  end?: number
  cursor?: string
}
export interface Gateway {
  readonly ready: boolean
  start(
    credentials: Credentials,
    domain: Domain,
    onMessage: (raw: unknown) => Promise<void>,
    signal: AbortSignal,
    onCardAction: (raw: unknown) => Promise<void>,
    onInvalidAppSecret?: () => void,
  ): Promise<{ botId: string; botName?: string }>
  stop(): Promise<void>
  isInternalGroup(chatId: string, signal: AbortSignal, requireUnrestricted?: boolean): Promise<boolean>
  listMessagePage(query: HistoryQuery, signal: AbortSignal): Promise<{ items: HistoryMessage[]; cursor?: string }>
  readGroupQuestionContext(source: GroupQuestionContextSource, signal: AbortSignal): Promise<string[]>
  download(messageId: string, media: Media, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string }>
  send(chatId: string, markdown: string, uuid: string, reply?: ReplyTarget): Promise<string>
  sendFile(chatId: string, file: OutboundFile, uuid: string, reply?: ReplyTarget, beforePost?: () => Promise<void>): Promise<string>
  sendCard(chatId: string, card: Record<string, unknown>, uuid: string, reply?: ReplyTarget): Promise<string>
  updateText(messageId: string, markdown: string): Promise<void>
  updateCard(messageId: string, card: Record<string, unknown>): Promise<void>
}
