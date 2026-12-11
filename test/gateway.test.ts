import { queuedMessageHandler, sdkHandlers } from '../src/sdk-socket.js'
import { describe, it, expect, vi } from 'vitest'
import type { MessageEvent } from '@agnes/plugin-runtime/channel-contract'
import { FeishuAdapter } from '../src/adapter.js'
import { feishuProvider } from '../src/index.js'
import { RealGateway } from '../src/gateway.js'
import { scopedAccountId } from '../src/pairing.js'
import type { SocketFactory, SocketOptions } from '../src/sdk-socket.js'
import { cardClick, payload, png } from './helpers.js'
function fixture(
  options: {
    redirect?: boolean
    limit?: boolean
    notReady?: boolean
    domain?: 'feishu' | 'lark'
    apiError?: boolean
    tokenError?: number
    botStatus?: number
    creatorAppId?: string
    creatorVersion?: string
    uploadError?: boolean
    beforeUploadResult?: () => Promise<void>
    externalGroup?: boolean
    restrictedGroup?: boolean
    groupHistory?: unknown[]
    historyPages?: Map<string, { items: unknown[]; has_more: boolean; page_token?: string }>
    historyDenied?: boolean
  } = {},
) {
  const calls: { url: string; init: RequestInit }[] = []
  let socketOptions!: SocketOptions
  const close = vi.fn()
  let messageCallback: ((raw: unknown) => Promise<void>) | undefined
  let cardCallback: ((raw: unknown) => Promise<void>) | undefined
  const cards: unknown[] = []
  let uploads = 0
  const socketFactory: SocketFactory = (value) => {
    socketOptions = value
    return {
      start: async (onMessage, onCard) => {
        messageCallback = onMessage
        cardCallback = onCard
        if (!options.notReady) value.onReady()
      },
      close,
    }
  }
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    if (url.includes('tenant_access_token'))
      return Response.json(options.tokenError
        ? { code: options.tokenError }
        : { code: 0, tenant_access_token: 'synthetic-token', expire: 7200 })
    if (url.endsWith('/bot/v3/info'))
      return Response.json({ code: 0, bot: { open_id: 'ou_bot', activate_status: options.botStatus ?? 2 } })
    if (url.includes('/im/v1/chats/')) return Response.json({ code: 0, data: {
      external: options.externalGroup ?? false,
      chat_mode: 'group',
      chat_status: 'normal',
      restricted_mode_setting: { status: options.restrictedGroup ?? false },
    } })
    if (url.includes('/im/v1/messages?') && init?.method === 'GET') return Response.json(options.historyDenied
      ? { code: 99991672 }
      : { code: 0, data: options.historyPages?.get(new URL(url).searchParams.get('page_token') ?? '')
        ?? { items: options.groupHistory, has_more: false } })
    if (url.includes('/application/v6/applications/'))
      return Response.json({
        code: 0,
        data: {
          app: {
            app_id: options.creatorAppId ?? 'cli_synthetic',
            creator_id: 'ou_creator',
            online_version_id: options.creatorVersion ?? 'version-1',
          },
        },
      })
    if (url.includes('/resources/'))
      return options.redirect
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://attacker.invalid/?secret=hidden' },
          })
        : new Response(png, {
            headers: {
              'content-type': 'image/png',
              'content-length': String(options.limit ? 100000 : png.length),
            },
          })
    if (url.endsWith('/im/v1/images') || url.endsWith('/im/v1/files')) {
      await options.beforeUploadResult?.()
      const field = url.endsWith('/images') ? 'image_key' : 'file_key'
      return Response.json(options.uploadError
        ? { code: 999, msg: 'synthetic-secret-must-not-leak' }
        : { code: 0, data: { [field]: 'upload_' + ++uploads } })
    }
    if (url.includes('/messages/') && (init?.method === 'PATCH' || init?.method === 'PUT'))
      return Response.json(options.apiError ? { code: 999 } : { code: 0, data: {} })
    if (url.includes('/messages?') || url.endsWith('/reply'))
      return Response.json(
        options.apiError
          ? { code: 999, msg: 'synthetic-secret-must-not-leak' }
          : { code: 0, data: { message_id: 'om_sent' } },
      )
    return Response.json({ code: 999, msg: 'synthetic-secret-must-not-leak' })
  }) as typeof fetch
  const gateway = new RealGateway({ fetchImpl, socketFactory })
  const stop = new AbortController()
  const start = () =>
    gateway.start(
      { appId: 'cli_synthetic', appSecret: 'synthetic' },
      options.domain ?? 'feishu',
      async () => {},
      stop.signal,
      async (raw) => {
        cards.push(raw)
      },
    )
  const adapter = new FeishuAdapter(feishuProvider.manifest, gateway, options.domain)
  const peer = { ownerOpenId: 'ou_user', ownerChatId: 'oc_chat', region: options.domain ?? 'feishu' } as const
  const events: MessageEvent[] = []
  const connect = (scoped = true, receiveGroupQuestions = false) => adapter.connect({
    credentials: { appId: 'cli_synthetic', appSecret: 'synthetic', ...(scoped ? peer : {}) },
    signal: stop.signal,
    log: { info() {}, warn() {}, error() {} },
    receiveGroupQuestions,
    onEvent(event) {
      if (event.kind === 'message') events.push(event)
    },
  })
  return {
    adapter,
    connect,
    target: { chatId: peer.ownerChatId, accountId: scopedAccountId('cli_synthetic', peer), deliveryKey: 'delivery' },
    gateway,
    cards,
    events,
    receive: (raw: unknown) => messageCallback!(raw),
    click: (raw: unknown) => cardCallback?.(raw),
    stop,
    start,
    calls,
    close,
    get socketOptions() {
      return socketOptions
    },
  }
}
describe('Feishu HTTP and official WS lifecycle boundary', () => {
  it('does not post the uploaded attachment when the group stops permitting delivery', async () => {
    const f = fixture()
    try {
      await f.start()
      await expect(f.gateway.sendFile(
        'oc_group', { name: 'report.png', mime: 'image/png', bytes: png }, 'delivery',
        { messageId: 'om_question', inThread: true },
        async () => { throw new Error('Group authorization changed') },
      )).rejects.toThrow('Group authorization changed')
      expect(f.calls.some(({ url }) => url.endsWith('/im/v1/images'))).toBe(true)
      expect(f.calls.some(({ url }) => url.endsWith('/reply'))).toBe(false)
    } finally {
      await f.gateway.stop()
    }
  })

  it.each([undefined, 'omt_scope'])('reads at most ten prior verified public texts in the exact chat or topic (%s)', async (thread) => {
    const time = 1760000000000
    const row = (id: string, text: string, offset = 1) => ({
      message_id: id, chat_id: 'oc_group', ...(thread ? { thread_id: thread } : {}),
      create_time: String(time - offset), msg_type: 'text', deleted: false, body: { content: JSON.stringify({ text }) },
    })
    const f = fixture({ historyPages: new Map([
      ['', { has_more: true, page_token: 'older', items: [
        row('om_request', 'current query'),
        row('om_quote', 'quoted text'),
        { ...row('om_other_chat', 'other chat'), chat_id: 'oc_other' },
        { ...row('om_cross_thread', 'other topic'), thread_id: 'omt_other' },
        { ...row('om_recalled', 'recalled text'), deleted: true },
        { ...row('om_image', 'attachment'), msg_type: 'image' },
        row('om_future', 'future', -1),
        row('om_same_time', 'same time', 0),
      ] }],
      ['older', { has_more: false, items: [
        row('om_recent', 'a'.repeat(501)),
        row('om_recent', 'duplicate result'),
        ...Array.from({ length: 13 }, (_, index) => row('om_valid_' + index, 'background ' + index, index + 2)),
      ] }],
    ]) })
    await f.connect(true, true)
    try {
      const original = payload('text', { text: '@_bot question' }, true)
      await f.receive({ ...original, message: {
        ...original.message, chat_id: 'oc_group', message_id: 'om_request', parent_id: 'om_quote',
        ...(thread ? { thread_id: thread } : {}), mentions: [{ key: '@_bot', id: { open_id: 'ou_bot' } }],
      } })
      const [event] = f.events
      const denied = [
        { ...event, sender: { ...event!.sender, userId: 'ou_other' } },
        { ...event, at: new Date(time + 10_000).toISOString() },
        { ...event, chat: { ...event!.chat, threadId: 'omt_other' } },
      ] as MessageEvent[]
      for (const invalid of denied) expect(await f.adapter.readGroupQuestionContext(invalid, f.stop.signal)).toEqual([])
      expect(f.calls.filter(({ url }) => url.includes('/im/v1/messages?'))).toEqual([])
      expect(await f.adapter.readGroupQuestionContext(event!, f.stop.signal)).toEqual([
        ...Array.from({ length: 9 }, (_, index) => 'background ' + (8 - index)), 'a'.repeat(500),
      ])
      const reads = f.calls.filter(({ url }) => url.includes('/im/v1/messages?'))
      expect(reads).toHaveLength(2)
      const query = new URL(reads[0]!.url)
      expect(query.origin).toBe('https://open.feishu.cn')
      expect(Object.fromEntries(query.searchParams)).toEqual({
        container_id_type: thread ? 'thread' : 'chat', container_id: thread ?? 'oc_group',
        sort_type: 'ByCreateTimeDesc', page_size: '30',
        ...(thread ? {} : { end_time: String(time / 1000) }),
      })
      expect(new Headers(reads[0]!.init.headers).get('authorization')).toBe('Bearer synthetic-token')
      expect(new URL(reads[1]!.url).searchParams.get('page_token')).toBe('older')
    } finally {
      await f.adapter.disconnect()
    }
  })

  it.each([undefined, 'omt_scope'])('paginates group history without dropping same-time messages (%s)', async (threadId) => {
    const at = 1760000000123
    const row = (id: string, overrides = {}) => ({
      message_id: id, chat_id: 'oc_group', thread_id: threadId, create_time: String(at),
      msg_type: 'text', body: { content: JSON.stringify({ text: id }) },
      sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
      ...overrides,
    })
    const f = fixture({ historyPages: new Map([
      ['', { items: [row('om_first')], has_more: true, page_token: 'cursor +/1=' }],
      ['cursor +/1=', { items: [
        row('om_other_chat', { chat_id: 'oc_other' }),
        row('om_recalled', { deleted: true }),
        ...(threadId ? [row('om_sibling', { thread_id: 'omt_other' })] : [
          row('om_too_early', { create_time: String(at - 2) }),
        ]),
      ], has_more: true, page_token: 'cursor2' }],
      ['cursor2', { items: [row('om_last', {
        sender: { id: 'cli_synthetic', id_type: 'app_id', sender_type: 'app' },
        ...(!threadId ? { thread_id: 'omt_root' } : {}),
      })], has_more: false, page_token: 'do-not-follow' }],
    ]) })
    await f.connect(false)
    try {
      const inbound = payload('text', { text: 'confirm group' }, true)
      await f.receive({ ...inbound, message: { ...inbound.message, chat_id: 'oc_group' } })
      expect(f.adapter.capabilities().read).toMatchObject({ history: true, threads: true })
      const start = new Date(at - 1).toISOString(), end = new Date(at + 1).toISOString()
      const read = (cursor?: string) => threadId
        ? f.adapter.listThread('oc_group', threadId, { order: 'asc', pageSize: 50, cursor })
        : f.adapter.listHistory('oc_group', { start, end, cursor })
      const first = await read()
      expect(first.cursor).toBe('cursor +/1=')
      const empty = await read(first.cursor)
      expect(empty).toEqual({ events: [], cursor: 'cursor2' })
      const last = await read(empty.cursor)
      expect(last.cursor).toBeUndefined()
      expect([...first.events, ...last.events]).toMatchObject([
        { messageId: 'om_first', text: 'om_first', chat: { id: 'oc_group' }, at: new Date(at).toISOString() },
        { messageId: 'om_last', text: 'om_last', chat: { id: 'oc_group', threadId: threadId ?? 'omt_root' },
          at: new Date(at).toISOString(), sender: { kind: 'bot', userId: 'cli_synthetic' } },
      ])
      const reads = f.calls.filter(({ url }) => url.includes('/im/v1/messages?'))
      expect(reads.map(({ url }) => Object.fromEntries(new URL(url).searchParams))).toEqual(
        [undefined, 'cursor +/1=', 'cursor2'].map((cursor) => ({
          container_id_type: threadId ? 'thread' : 'chat', container_id: threadId ?? 'oc_group',
          sort_type: 'ByCreateTimeAsc', page_size: '50',
          ...(threadId ? {} : { start_time: '1760000000', end_time: '1760000001' }),
          ...(cursor ? { page_token: cursor } : {}),
        })),
      )
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('can reply to a verified older approval card after reconnecting', async () => {
    const f = fixture()
    await f.connect()
    try {
      const target = { ...f.target, chatType: 'dm' as const }
      const message = {
        replyTo: { chatId: target.chatId, messageId: 'om_card', cardBizId: 'om_card', accountId: target.accountId },
        blocks: [{ kind: 'text' as const, markdown: '这张审批卡已失效或已处理，请在 AGH 查看。' }],
      }
      const id = 'approval:' + JSON.stringify({ d: 'session/decision/1', v: 'allowed-once' })
      const value = { id, t: 'dm', c: target.chatId }
      await f.click(cardClick({ ...value, c: 'oc_other' }))
      await expect(f.adapter.send(target, message)).rejects.toThrow('TARGET_UNCONFIRMED')
      await f.click(cardClick(value))
      await expect(f.adapter.send(target, message)).resolves.toMatchObject({ messageId: 'om_sent' })
      expect(f.calls.filter(({ url }) => url.endsWith('/im/v1/messages/om_card/reply'))).toHaveLength(1)
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('withholds a context-derived reply when group restrictions changed and preserves a current-only reply', async () => {
    const options = { externalGroup: false, restrictedGroup: false, historyDenied: true, groupHistory: [{
      message_id: 'om_background', chat_id: 'oc_group', create_time: '1759999999999',
      msg_type: 'text', body: { content: '{"text":"context"}' },
    }] }
    const f = fixture(options)
    await f.connect(true, true)
    try {
      const original = payload('text', { text: '@_bot question' }, true)
      const receive = (messageId: string) => f.receive({ ...original, message: {
        ...original.message, chat_id: 'oc_group', message_id: messageId, mentions: [{ key: '@_bot', id: { open_id: 'ou_bot' } }],
      } })
      await receive('om_request')
      const [event] = f.events
      expect(await f.adapter.readGroupQuestionContext(event!, f.stop.signal)).toEqual([])
      options.historyDenied = false
      options.externalGroup = true
      const deniedReads = f.calls.filter(({ url }) => url.includes('/im/v1/messages?')).length
      expect(await f.adapter.readGroupQuestionContext(event!, f.stop.signal)).toEqual([])
      expect(f.calls.filter(({ url }) => url.includes('/im/v1/messages?'))).toHaveLength(deniedReads)
      options.externalGroup = false
      expect(await f.adapter.readGroupQuestionContext(event!, f.stop.signal)).toEqual(['context'])
      await receive('om_request')
      options.restrictedGroup = true
      const target = { ...f.target, chatType: 'group' as const, chatId: 'oc_group' }
      const response = (messageId: string) => ({
        replyTo: { chatId: target.chatId, messageId }, blocks: [{ kind: 'text' as const, markdown: 'answer' }],
      })
      await expect(f.adapter.send(target, response('om_request'))).rejects.toThrow('TARGET_UNCONFIRMED')
      const reads = f.calls.filter(({ url }) => url.includes('/im/v1/messages?')).length
      await receive('om_no_context')
      expect(await f.adapter.readGroupQuestionContext(f.events.at(-1)!, f.stop.signal)).toEqual([])
      expect(f.calls.filter(({ url }) => url.includes('/im/v1/messages?'))).toHaveLength(reads)
      await expect(f.adapter.send(target, response('om_no_context'))).resolves.toMatchObject({ messageId: 'om_sent' })
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('does not mark a question with background returned after context cancellation', async () => {
    const f = fixture({ restrictedGroup: true })
    await f.connect(true, true)
    try {
      const original = payload('text', { text: '@_bot question' }, true)
      await f.receive({ ...original, message: {
        ...original.message, chat_id: 'oc_group', mentions: [{ key: '@_bot', id: { open_id: 'ou_bot' } }],
      } })
      let resolveLate!: (texts: string[]) => void
      const platform = new Promise<string[]>((resolve) => { resolveLate = resolve })
      vi.spyOn(f.gateway, 'readGroupQuestionContext').mockReturnValueOnce(platform)
      const abort = new AbortController()
      const context = f.adapter.readGroupQuestionContext(f.events[0]!, abort.signal)
      abort.abort()
      await expect(context).resolves.toEqual([])
      resolveLate(['late permanent context'])
      await platform
      await expect(f.adapter.send({ ...f.target, chatType: 'group', chatId: 'oc_group' }, {
        replyTo: { chatId: 'oc_group', messageId: original.message.message_id },
        blocks: [{ kind: 'text', markdown: 'current-only answer' }],
      })).resolves.toMatchObject({ messageId: 'om_sent' })
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('opens the setup socket before looking up an active bot', async () => {
    const options = { botStatus: 1 }
    const f = fixture(options)
    try {
      await f.gateway.startPairing(
        { appId: 'cli_synthetic', appSecret: 'synthetic' }, 'feishu', async () => {}, f.stop.signal,
      )
      expect(f.gateway.ready).toBe(true)
      expect(f.calls).toEqual([])
      await expect(f.gateway.pairingBot()).rejects.toThrow('BOT_ID')
      expect(f.gateway.ready).toBe(true)
      options.botStatus = 2
      await expect(f.gateway.pairingBot()).resolves.toEqual({ botId: 'ou_bot' })
    } finally {
      await f.gateway.stop()
    }
  })

  it('reads only the connected Lark app creator and requires its published version', async () => {
    const options = { creatorAppId: 'cli_synthetic', creatorVersion: 'published' }
    const f = fixture(options)
    try {
      await f.gateway.startPairing(
        { appId: 'cli_synthetic', appSecret: 'synthetic' }, 'lark', async () => {}, f.stop.signal,
      )
      await expect(f.gateway.appCreator()).resolves.toBe('ou_creator')
      expect(f.calls.at(-1)?.url).toBe(
        'https://open.larksuite.com/open-apis/application/v6/applications/cli_synthetic?lang=en_us&user_id_type=open_id',
      )
      options.creatorAppId = 'cli_other'
      await expect(f.gateway.appCreator()).rejects.toThrow('APP_CREATOR')
      options.creatorAppId = 'cli_synthetic'
      options.creatorVersion = ''
      await expect(f.gateway.appCreator()).rejects.toThrow('APP_CREATOR')
    } finally {
      await f.gateway.stop()
    }
  })

  it.each([[10015, true], [10013, false]] as const)(
    'uses tenant token error %i to require reauthorization only for an invalid App Secret',
    async (tokenError, expired) => {
      const f = fixture({ tokenError })
      const adapter = new FeishuAdapter(feishuProvider.manifest, f.gateway)
      const onStateChange = vi.fn()
      await expect(adapter.connect({
        credentials: {
          appId: 'cli_synthetic',
          appSecret: 'synthetic',
          ownerOpenId: 'ou_user',
          ownerChatId: 'oc_chat',
          region: 'feishu',
        },
        signal: f.stop.signal,
        log: { info() {}, warn() {}, error() {} },
        onEvent() {},
        onStateChange,
      })).rejects.toThrow(`Feishu API (${tokenError})`)
      expect(onStateChange.mock.calls).toEqual(
        expired ? [[{ status: 'auth-expired', code: 'invalid-app-secret' }]] : [],
      )
    },
  )

  it.each(['feishu', 'lark'] as const)(
    'authenticates to the fixed %s origin and downloads real bounded bytes',
    async (domain) => {
      const f = fixture({ domain })
      try {
        expect(await f.start()).toEqual({ botId: 'ou_bot' })
        const result = await f.gateway.download(
          'om/1',
          { key: 'img/2', kind: 'image', name: 'image.png', mime: 'image/png' },
          1024,
        )
        expect(result.bytes).toEqual(new Uint8Array(png))
        expect(f.calls.filter((x) => x.url.includes('tenant_access_token'))).toHaveLength(1)
        const call = f.calls.find((x) => x.url.includes('/resources/'))!
        expect(call.url).toContain('/messages/om%2F1/resources/img%2F2?type=image')
        expect(call.init.redirect).toBe('manual')
        expect(
          call.url.startsWith(
            domain === 'feishu' ? 'https://open.feishu.cn/' : 'https://open.larksuite.com/',
          ),
        ).toBe(true)
        expect(await f.gateway.send('oc_chat', 'hello', 'stable-uuid')).toBe('om_sent')
        const sent = JSON.parse(f.calls.at(-1)!.init.body as string)
        expect(sent).toMatchObject({ receive_id: 'oc_chat', uuid: 'stable-uuid', msg_type: 'post' })
        expect(JSON.parse(sent.content)).toEqual({ zh_cn: { content: [[{ tag: 'md', text: 'hello' }]] } })
      } finally {
        await f.gateway.stop()
      }
    },
  )
  it.each([
    ['feishu', 'chart.png', 'image/png', png, 'images', 'image_type', 'message', 'image', 'image_key'],
    ['lark', 'clip.mp4', 'video/mp4', new Uint8Array([1]), 'files', 'file_type', 'mp4', 'media', 'file_key'],
    ['feishu', 'voice.opus', 'audio/ogg', new Uint8Array([2]), 'files', 'file_type', 'opus', 'audio', 'file_key'],
    ['feishu', 'report.pdf', 'application/pdf', new Uint8Array([3]), 'files', 'file_type', 'stream', 'file', 'file_key'],
    ['feishu', 'diagram.svg', 'image/svg+xml', new Uint8Array([4]), 'files', 'file_type', 'stream', 'file', 'file_key'],
    ['feishu', 'large.png', 'image/png', new Uint8Array(10_000_001), 'files', 'file_type', 'stream', 'file', 'file_key'],
  ] as const)(
    'sends a %s %s attachment using the matching upload and message types',
    async (domain, name, mime, bytes, path, field, type, messageType, key) => {
      const f = fixture({ domain })
      await f.connect()
      try {
        const message = { blocks: [{ kind: 'file' as const, name, mime, bytes }] }
        await expect(f.adapter.send({ ...f.target, chatId: 'oc_other' }, message))
          .rejects.toThrow('TARGET_UNCONFIRMED')
        await expect(f.adapter.send(f.target, message)).resolves.toMatchObject({ messageId: 'om_sent' })
        await f.adapter.send(f.target, message)
        const uploads = f.calls.filter((call) => call.url.endsWith('/im/v1/' + path))
        expect(uploads).toHaveLength(2)
        const { url, init } = uploads[0]!
        expect(url).toBe('https://' + (domain === 'feishu' ? 'open.feishu.cn' : 'open.larksuite.com') + '/open-apis/im/v1/' + path)
        expect(init.method).toBe('POST')
        expect(init.redirect).toBe('manual')
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer synthetic-token')
        expect(new Headers(init.headers).has('content-type')).toBe(false)
        const form = init.body as FormData
        expect(form.get(field)).toBe(type)
        if (path === 'files') expect(form.get('file_name')).toBe(name)
        const file = form.get(path === 'images' ? 'image' : 'file') as File
        expect(file.name).toBe(name)
        expect(file.type).toBe(mime)
        expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
        const sends = f.calls.filter((call) => call.url.includes('/messages?'))
          .map((call) => JSON.parse(String(call.init.body)))
        expect(sends).toEqual(['upload_1', 'upload_2'].map((uploadKey) => ({
          receive_id: 'oc_chat',
          msg_type: messageType,
          content: JSON.stringify({ [key]: uploadKey }),
          uuid: expect.stringMatching(/^[a-f\d]{48}$/),
        })))
        expect(sends[0].uuid).toBe(sends[1].uuid)
      } finally {
        await f.adapter.disconnect()
      }
    },
  )

  it('preserves text ordering and the fallback for attachments without bytes', async () => {
    const f = fixture()
    await f.connect()
    try {
      await f.adapter.send(f.target, { blocks: [
        { kind: 'text', markdown: 'before' },
        { kind: 'file', name: 'chart.png', mime: 'image/png', bytes: png },
        { kind: 'file', name: 'remote.pdf', mime: 'application/pdf', url: 'https://do-not-fetch.invalid/file' },
        { kind: 'text', markdown: 'after' },
      ] })
      expect(f.calls.slice(2).map(({ url }) => new URL(url).pathname)).toEqual([
        '/open-apis/im/v1/messages',
        '/open-apis/im/v1/images',
        '/open-apis/im/v1/messages',
        '/open-apis/im/v1/messages',
      ])
      const messages = f.calls.filter((call) => call.url.includes('/messages?'))
        .map((call) => JSON.parse(String(call.init.body)))
      expect(messages.map(({ msg_type }) => msg_type)).toEqual(['post', 'image', 'post'])
      expect(JSON.parse(messages[2].content).zh_cn.content[0][0].text)
        .toBe('remote.pdf（请在 AGH 中查看）\n\nafter')
    } finally {
      await f.adapter.disconnect()
    }
  })

  it.each(['feishu', 'lark'] as const)('replies on %s to the original message and retains its topic for every part', async (domain) => {
    const f = fixture({ domain })
    await f.connect(false)
    try {
      const incoming = payload('text', { text: 'question' }, true)
      await f.receive({ ...incoming, message: { ...incoming.message, thread_id: 'omt_topic' } })
      const target = { chatId: 'oc_chat', threadId: 'omt_topic', deliveryKey: 'reply' }
      const message = {
        replyTo: { chatId: 'oc_chat', messageId: 'om_message' },
        blocks: [
          { kind: 'text' as const, markdown: 'answer' },
          { kind: 'file' as const, name: 'chart.png', mime: 'image/png', bytes: png },
          { kind: 'card' as const, title: 'status', body: 'done' },
        ],
      }
      await expect(f.adapter.send({ ...target, threadId: 'omt_other' }, message)).rejects.toThrow('TARGET_UNCONFIRMED')
      expect(f.calls.some(({ url }) => url.includes('/messages'))).toBe(false)
      await expect(f.adapter.send(target, message)).resolves.toMatchObject({ messageId: 'om_sent' })
      await f.adapter.send(target, message)
      const sends = f.calls.filter(({ url }) => url.includes('/messages'))
      const origin = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
      expect(sends.map(({ url, init }) => [url, init.method])).toEqual(
        Array.from({ length: 6 }, () => [`${origin}/open-apis/im/v1/messages/om_message/reply`, 'POST']),
      )
      const bodies = sends.map(({ init }) => JSON.parse(String(init.body)))
      expect(bodies.slice(0, 3).map(({ msg_type, reply_in_thread }) => [msg_type, reply_in_thread])).toEqual([
        ['post', true], ['image', true], ['interactive', true],
      ])
      expect(bodies.slice(0, 3).map(({ content }) => JSON.parse(content))).toEqual([
        { zh_cn: { content: [[{ tag: 'md', text: 'answer' }]] } },
        { image_key: 'upload_1' },
        expect.objectContaining({ schema: '2.0' }),
      ])
      expect(bodies).not.toContainEqual(expect.objectContaining({ receive_id: expect.anything() }))
      expect(bodies.slice(3).map(({ uuid }) => uuid)).toEqual(bodies.slice(0, 3).map(({ uuid }) => uuid))
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('constrains a bound DM reply to the verified owner and original chat', async () => {
    const f = fixture()
    await f.connect()
    try {
      const incoming = payload()
      await f.receive(incoming)
      await f.receive({ ...incoming, message: { ...incoming.message, message_id: 'om_other', chat_id: 'oc_other' } })
      const blocks = [{ kind: 'text' as const, markdown: 'answer' }]
      const replyTo = { chatId: 'oc_chat', messageId: 'om_message' }
      await expect(f.adapter.send(f.target, { blocks, replyTo: { ...replyTo, chatId: 'oc_other' } }))
        .rejects.toThrow('TARGET_UNCONFIRMED')
      await expect(f.adapter.send(f.target, { blocks, replyTo: { ...replyTo, messageId: 'om_other' } }))
        .rejects.toThrow('TARGET_UNCONFIRMED')
      await expect(f.adapter.send({ ...f.target, threadId: 'omt_other' }, { blocks }))
        .rejects.toThrow('TARGET_UNCONFIRMED')
      expect(f.calls.some(({ url }) => url.includes('/messages'))).toBe(false)
      await f.adapter.send(f.target, { blocks, replyTo })
      expect(JSON.parse(String(f.calls.at(-1)!.init.body))).not.toHaveProperty('reply_in_thread')
      expect(f.calls.at(-1)?.url).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_message/reply')
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('fails a rejected upload without sending a message or exposing a platform response', async () => {
    const f = fixture({ uploadError: true })
    await f.connect()
    try {
      await expect(f.adapter.send(f.target, {
        blocks: [{ kind: 'file', name: 'chart.png', mime: 'image/png', bytes: png }],
      })).rejects.toThrow(/^Feishu API \(999\)$/)
      expect(f.calls.some((call) => call.url.includes('/messages?'))).toBe(false)
    } finally {
      await f.adapter.disconnect()
    }
  })

  it('cannot send an upload from a retired connection after reconnect', async () => {
    let started!: () => void
    let finishUpload!: () => void
    const uploading = new Promise<void>((resolve) => { started = resolve })
    const upload = new Promise<void>((resolve) => { finishUpload = resolve })
    const f = fixture({ beforeUploadResult: () => {
      started()
      return upload
    } })
    await f.connect()
    try {
      const sending = f.adapter.send(f.target, {
        blocks: [{ kind: 'file', name: 'chart.png', mime: 'image/png', bytes: png }],
      })
      const cancelled = expect(sending).rejects.toThrow('CANCELLED')
      await Promise.race([uploading, sending])
      await f.connect()
      finishUpload()
      await cancelled
      expect(f.calls.some((call) => call.url.includes('/messages?'))).toBe(false)
    } finally {
      finishUpload()
      await f.adapter.disconnect()
    }
  })

  it('refuses media redirects without sending a token to another origin', async () => {
    const f = fixture({ redirect: true })
    try {
      await f.start()
      await expect(
        f.gateway.download('om', { key: 'img', kind: 'image', name: 'x', mime: 'image/png' }, 1024),
      ).rejects.toMatchObject({ reason: 'REDIRECT' })
      expect(f.calls.some((x) => x.url.includes('attacker.invalid'))).toBe(false)
    } finally {
      await f.gateway.stop()
    }
  })
  it('refuses encoded-dot resource path traversal before making a resource request', async () => {
    const f = fixture()
    try {
      await f.start()
      await expect(
        f.gateway.download('..', { key: '.', kind: 'image', name: 'x', mime: 'image/png' }, 1024),
      ).rejects.toMatchObject({ reason: 'RESPONSE' })
      expect(f.calls.some((x) => x.url.includes('/resources/'))).toBe(false)
    } finally {
      await f.gateway.stop()
    }
  })
  it('refuses oversized media before reading its body', async () => {
    const f = fixture({ limit: true })
    try {
      await f.start()
      await expect(
        f.gateway.download('om', { key: 'img', kind: 'image', name: 'x', mime: 'image/png' }, 1024),
      ).rejects.toMatchObject({ reason: 'LIMIT' })
    } finally {
      await f.gateway.stop()
    }
  })
  it('gates sends during reconnect and disables a retired connection', async () => {
    const f = fixture()
    await f.start()
    f.socketOptions.onReconnecting()
    await expect(f.gateway.send('oc', 'text', 'uuid')).rejects.toMatchObject({ reason: 'NOT_CONNECTED' })
    f.socketOptions.onReconnected()
    expect(await f.gateway.send('oc', 'text', 'uuid')).toBe('om_sent')
    await f.gateway.stop()
    expect(f.close).toHaveBeenCalled()
    expect(f.gateway.ready).toBe(false)
    f.socketOptions.onReconnected()
    expect(f.gateway.ready).toBe(false)
  })
  it('cancels an in-flight handshake, closes the socket and clears its deadline', async () => {
    const f = fixture({ notReady: true })
    const starting = f.start()
    const failure = expect(starting).rejects.toMatchObject({ reason: 'CANCELLED' })
    await vi.waitFor(() => expect(f.socketOptions).toBeDefined())
    f.stop.abort()
    await failure
    expect(f.close).toHaveBeenCalled()
    expect(f.gateway.ready).toBe(false)
  })
  it('masks platform response bodies and does not reuse a token after stop', async () => {
    const f = fixture({ apiError: true })
    await f.start()
    await expect(f.gateway.send('oc', 'hello', 'id')).rejects.toThrow('Feishu API (999)')
    await expect(f.gateway.send('oc', 'hello', 'id')).rejects.not.toThrow('synthetic-secret-must-not-leak')
    await f.gateway.stop()
    await f.start()
    expect(f.calls.filter((x) => x.url.includes('tenant_access_token'))).toHaveLength(2)
    await f.gateway.stop()
  })
})

it('does not send with a retired cached token after cancellation', async () => {
  const f = fixture()
  await f.start()
  const sending = f.gateway.send('oc', 'hello', 'id')
  const refused = expect(sending).rejects.toMatchObject({ reason: 'CANCELLED' })
  await f.gateway.stop()
  await refused
  expect(f.calls.some((x) => x.url.includes('/messages?'))).toBe(false)
})
it('clears the handshake deadline even if socket construction throws synchronously', async () => {
  vi.useFakeTimers()
  const gateway = new RealGateway({
    fetchImpl: async (input) =>
      String(input).includes('tenant_access_token')
        ? Response.json({ code: 0, tenant_access_token: 'synthetic', expire: 7200 })
        : Response.json({ code: 0, bot: { open_id: 'ou_bot' } }),
    socketFactory: () => {
      throw new Error('secret must not leak')
    },
  })
  try {
    await expect(
      gateway.start(
        { appId: 'cli_synthetic', appSecret: 'synthetic' },
        'feishu',
        async () => {},
        new AbortController().signal,
        async () => {},
      ),
    ).rejects.toThrow('Feishu CONNECT')
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    await gateway.stop()
    vi.useRealTimers()
  }
})

it('acknowledges queued messages without waiting for slow media work', async () => {
  let release!: () => void
  let finished = false
  const work = new Promise<void>(
    (resolve) =>
      (release = () => {
        finished = true
        resolve()
      }),
  )
  const callback = queuedMessageHandler(() => work)
  await expect(callback({})).resolves.toEqual({})
  expect(finished).toBe(false)
  release()
  await work
  expect(finished).toBe(true)
})
it('does not acknowledge synchronous queue refusal and absorbs asynchronous processing errors', async () => {
  await expect(
    queuedMessageHandler(() => {
      throw new Error('queue full')
    })({}),
  ).rejects.toThrow('queue full')
  await expect(
    queuedMessageHandler(() => Promise.reject(new Error('synthetic secret')))({}),
  ).resolves.toEqual({})
})

it('sends an interactive card as msg_type interactive with the card JSON as content', async () => {
  const f = fixture()
  await f.start()
  const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'hi' }] } }
  expect(await f.gateway.sendCard('oc_chat', card, 'card-uuid')).toBe('om_sent')
  const sent = JSON.parse(f.calls.at(-1)!.init.body as string)
  expect(sent).toMatchObject({ receive_id: 'oc_chat', uuid: 'card-uuid', msg_type: 'interactive' })
  expect(JSON.parse(sent.content)).toEqual(card)
  await f.gateway.stop()
})
it('forwards card clicks to the card handler only while the connection is current', async () => {
  const f = fixture()
  await f.start()
  await f.click({ context: { open_message_id: 'om_card' } })
  expect(f.cards).toEqual([{ context: { open_message_id: 'om_card' } }])
  await f.gateway.stop()
  await f.click({ late: true })
  expect(f.cards).toHaveLength(1)
})
it('registers message and card.action.trigger handlers and answers a card callback without changing the card', async () => {
  const seen: unknown[] = []
  const handlers = sdkHandlers(
    async () => {},
    async (raw) => {
      seen.push(raw)
    },
  )
  expect(Object.keys(handlers).sort()).toEqual(['card.action.trigger', 'im.message.receive_v1'])
  await expect(handlers['card.action.trigger']({ operator: {} })).resolves.toEqual({})
  expect(seen).toEqual([{ operator: {} }])
})

it('edits cards and posts with authenticated encoded message ids and fails on API errors', async () => {
  const f = fixture()
  await f.start()
  const card = { schema: '2.0', config: { update_multi: true }, body: { elements: [] } }
  await f.gateway.updateCard('om/1', card)
  const patch = f.calls.at(-1)!
  expect(patch.url).toContain('/messages/om%2F1')
  expect(patch.init.method).toBe('PATCH')
  expect(JSON.parse(JSON.parse(patch.init.body as string).content)).toEqual(card)
  await f.gateway.updateText('om/2', 'hello')
  expect(f.calls.at(-1)!.init.method).toBe('PUT')
  expect(JSON.parse(f.calls.at(-1)!.init.body as string)).toMatchObject({ msg_type: 'post' })
  await f.gateway.stop()
  await expect(f.gateway.updateCard('om/1', card)).rejects.toThrow('NOT_CONNECTED')
  const bad = fixture({ apiError: true })
  await bad.start()
  await expect(bad.gateway.updateCard('om/1', card)).rejects.toThrow('API')
  await bad.gateway.stop()
})
