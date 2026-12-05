import { expect, it, vi } from 'vitest'
import type { Credentials, Domain } from '../src/contracts.js'
import { beginFeishuPairing, scopedAccountId } from '../src/pairing.js'
import { FakeGateway, payload as fixturePayload } from './helpers.js'

const account = { client_id: 'cli_test', client_secret: 'test-app-secret' }
const qrInfo = { url: 'https://open.feishu.cn/page/example', expireIn: 600 }
const waitForMessageHint = '发送一条普通私聊消息完成绑定'
const payload = (...args: Parameters<typeof fixturePayload>) => {
  const event = fixturePayload(...args)
  return { ...event, message: { ...event.message, create_time: String(Date.now()) } }
}

class PairingGateway extends FakeGateway {
  async startPairing(
    credentials: Credentials,
    domain: Domain,
    handler: (raw: unknown) => Promise<void>,
    signal: AbortSignal,
  ) {
    await this.start(credentials, domain, handler, signal)
  }
  pairingBot = vi.fn(async () => ({ botId: 'ou_bot', botName: 'Test bot' }))
  appCreator = vi.fn(async () => 'ou_creator')
}

function pairing(options: {
  scanner?: string
  lark?: boolean
  gateway?: PairingGateway
  expireIn?: number
  beginPrivateMessageWait?: () => number
} = {}) {
  const gateway = options.gateway ?? new PairingGateway()
  const signal = new AbortController().signal
  const start = vi.spyOn(gateway, 'startPairing')
  const log = { info() {}, warn: vi.fn(), error() {} }
  const flow = beginFeishuPairing(signal, log, {
    gateway: () => gateway,
    ...(options.beginPrivateMessageWait ? { beginPrivateMessageWait: options.beginPrivateMessageWait } : {}),
    async register(request) {
      request.onQRCodeReady({ ...qrInfo, expireIn: options.expireIn ?? qrInfo.expireIn })
      if (options.lark) request.onStatusChange?.({ status: 'domain_switched' })
      return { ...account, ...(options.scanner ? { user_info: { open_id: options.scanner } } : {}) }
    },
  })
  const next = () => flow.next(signal)
  const expectQr = async () =>
    expect(await next()).toMatchObject({ state: 'qr', qrPayload: qrInfo.url })
  const ready = (timeout = 1_000) =>
    vi.waitFor(async () => {
      const result = await next()
      expect(result).toMatchObject({ state: 'scanned', hint: expect.stringContaining(waitForMessageHint) })
      return result
    }, { timeout })
  return { flow, gateway, start, log, next, expectQr, ready }
}

it('accepts the first ordinary private message from the Feishu scanner and closes the temporary socket', async () => {
  const f = pairing({ scanner: 'ou_user' })
  try {
    await f.expectQr()
    await f.ready()
    const valid = payload('text', { text: 'An ordinary first private message' })
    await f.gateway.emit(payload('text', { text: 'group message' }, true))
    await f.gateway.emit({ app_id: 'cli_different', ...valid })
    await f.gateway.emit({
      ...valid,
      message: { ...valid.message, create_time: String(Date.now() - 60_000) },
    })
    await f.gateway.emit({ ...valid, sender: { ...valid.sender, sender_id: { open_id: 'ou_other' } } })
    await f.gateway.emit({ ...valid, sender: { ...valid.sender, sender_type: 'app' } })
    await f.gateway.emit(payload('text', { text: 'AGH LINK 0123456789abcdef0123456789abcdef' }))
    expect(await f.next()).toMatchObject({ state: 'scanned' })
    expect(f.gateway.appCreator).not.toHaveBeenCalled()
    expect(f.gateway.sent).toEqual([])
    await f.gateway.emit(valid)
    await vi.waitFor(async () => {
      expect(await f.next()).toEqual({
        state: 'completed',
        credentials: {
          appId: account.client_id,
          appSecret: account.client_secret,
          ownerOpenId: 'ou_user',
          ownerChatId: 'oc_chat',
          region: 'feishu',
          pairingMessageId: 'om_message',
        },
        accountMeta: {
          accountId: scopedAccountId(account.client_id, {
            ownerOpenId: 'ou_user', ownerChatId: 'oc_chat', region: 'feishu',
          }),
        },
        firstMessage: {
          messageId: 'om_message',
          chatId: 'oc_chat',
          userId: 'ou_user',
          content: [{ type: 'text', text: 'An ordinary first private message' }],
        },
      })
      expect(f.gateway.ready).toBe(false)
    })
  } finally {
    await f.flow.cancel?.()
  }
})

it('keeps the verified scanner’s first private message while bot verification is pending', async () => {
  const gateway = new PairingGateway()
  let confirmBot!: (bot: { botId: string; botName: string }) => void
  gateway.pairingBot.mockReturnValueOnce(new Promise((resolve) => { confirmBot = resolve }))
  const f = pairing({ scanner: 'ou_user', gateway })
  try {
    await f.expectQr()
    await vi.waitFor(() => expect(gateway.pairingBot).toHaveBeenCalled())
    const first = payload('text', { text: 'An early private message' })
    await gateway.emit({
      ...first,
      sender: { ...first.sender, sender_id: { open_id: 'ou_other' } },
      message: { ...first.message, message_id: 'om_other_sender' },
    })
    await gateway.emit({ ...first, app_id: 'cli_other', message: { ...first.message, message_id: 'om_other_app' } })
    await gateway.emit(first)
    await gateway.emit({
      ...first,
      message: { ...first.message, message_id: 'om_second' },
    })
    expect(await f.next()).toMatchObject({ state: 'scanned' })
    confirmBot({ botId: 'ou_bot', botName: 'Test bot' })
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({
        state: 'completed',
        credentials: { ownerOpenId: 'ou_user', ownerChatId: 'oc_chat', pairingMessageId: 'om_message' },
        firstMessage: { content: [{ type: 'text', text: 'An early private message' }] },
      })
    })
  } finally {
    confirmBot({ botId: 'ou_bot', botName: 'Test bot' })
    await f.flow.cancel?.()
  }
})

it('completes identity verification without submitting an incomplete first message with media', async () => {
  const f = pairing({ scanner: 'ou_user' })
  try {
    await f.expectQr()
    await f.ready()
    await f.gateway.emit(payload('file', { file_key: 'file_01', file_name: 'report.xlsx' }))
    await vi.waitFor(async () => {
      const result = await f.next()
      expect(result).toMatchObject({ state: 'completed', credentials: { pairingMessageId: 'om_message' } })
      expect(result).not.toHaveProperty('firstMessage')
    })
  } finally {
    await f.flow.cancel?.()
  }
})

it('requires an authenticated app creator DM when Lark omits the scanner identity', async () => {
  const f = pairing({ lark: true })
  try {
    await f.expectQr()
    expect(await f.ready()).toMatchObject({
      hint: expect.stringContaining('https://applink.larksuite.com/client/bot/open?appId=cli_test'),
    })
    expect(f.start.mock.calls[0]?.[1]).toBe('lark')
    await f.gateway.emit(payload())
    expect(await f.next()).toMatchObject({ state: 'scanned' })
    const message = payload('text', { text: 'Hello from the creator' })
    await f.gateway.emit({ ...message, sender: { ...message.sender, sender_id: { open_id: 'ou_creator' } } })
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({
        state: 'completed',
        credentials: { ownerOpenId: 'ou_creator', ownerChatId: 'oc_chat', region: 'lark' },
      })
    })
  } finally {
    await f.flow.cancel?.()
  }
})

it('refuses pairing when Feishu cannot confirm the creator and logs only the setup stage', async () => {
  const gateway = new PairingGateway()
  gateway.appCreator.mockRejectedValueOnce(new Error('synthetic-secret-must-not-leak'))
  const f = pairing({ gateway })
  await f.expectQr()
  await vi.waitFor(async () => {
    expect(await f.next()).toMatchObject({
      state: 'failed',
      code: 'feishu-identity-missing',
      message: expect.stringContaining('管理应用自身资源'),
    })
    expect(gateway.ready).toBe(false)
  })
  expect(f.log.warn.mock.calls).toEqual([
    ['Feishu bot setup did not complete', { stage: 'identity-missing', reason: 'platform-error', ignoredMessages: 0 }],
  ])
})

it('retains the socket failure stage without returning platform error details', async () => {
  const f = pairing({ scanner: 'ou_user' })
  f.start.mockRejectedValueOnce(new Error('synthetic-secret-must-not-leak'))
  await f.expectQr()
  await vi.waitFor(async () => {
    const state = await f.next()
    expect(state).toMatchObject({
      state: 'failed',
      code: 'feishu-socket',
      message: expect.stringContaining('飞书长连接未建立'),
    })
    expect(JSON.stringify(state)).not.toContain('synthetic-secret-must-not-leak')
  })
})

it('retains a verified scanner message during publication and binds only after activation', async () => {
  const gateway = new PairingGateway()
  let rejectUnpublished!: (error: Error) => void
  gateway.pairingBot.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectUnpublished = reject }))
  const f = pairing({ scanner: 'ou_user', gateway })
  try {
    await f.expectQr()
    await vi.waitFor(() => expect(gateway.pairingBot).toHaveBeenCalled())
    rejectUnpublished(new Error('not yet published'))
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({ state: 'scanned', hint: expect.stringContaining('再发布应用') })
      expect(gateway.ready).toBe(true)
    })
    await gateway.emit(payload('text', { text: 'Early message' }))
    expect(await f.next()).toMatchObject({ state: 'scanned' })
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({
        state: 'completed',
        credentials: { pairingMessageId: 'om_message' },
        firstMessage: { content: [{ type: 'text', text: 'Early message' }] },
      })
    }, { timeout: 5_000 })
  } finally {
    rejectUnpublished(new Error('not yet published'))
    await f.flow.cancel?.()
  }
}, 8_000)

it('does not accept a late socket event after cancellation', async () => {
  const f = pairing({ scanner: 'ou_user' })
  await f.expectQr()
  await f.ready()
  await f.flow.cancel?.()
  expect(f.gateway.ready).toBe(false)
  await f.gateway.emit(payload())
  expect(await f.next()).toMatchObject({ state: 'expired' })
  expect(f.log.warn).not.toHaveBeenCalled()
})

it('rejects a verification URL outside the Feishu and Lark domains', async () => {
  const signal = new AbortController().signal
  const gateway = vi.fn(() => new PairingGateway())
  const log = { info() {}, warn: vi.fn(), error() {} }
  const flow = beginFeishuPairing(signal, log, {
    gateway,
    async register(options) {
      options.onQRCodeReady({ ...qrInfo, url: 'https://feishu.cn.attacker.invalid/scan' })
      return account
    },
  })
  expect(await flow.next(signal)).toMatchObject({ state: 'failed' })
  expect(gateway).not.toHaveBeenCalled()
  expect(log.warn).toHaveBeenCalledWith('Feishu bot setup did not complete', {
    stage: 'registration', reason: 'platform-error', ignoredMessages: 0,
  })
})

it('expires a pending private message and retires its socket', async () => {
  vi.useFakeTimers()
  const f = pairing({ scanner: 'ou_user', expireIn: 1 })
  try {
    await f.expectQr()
    await vi.advanceTimersByTimeAsync(1001)
    expect(await f.next()).toMatchObject({ state: 'expired', message: expect.stringContaining('未收到已核验账号的私聊') })
    expect(f.gateway.ready).toBe(false)
    expect(f.log.warn).toHaveBeenCalledWith('Feishu bot setup did not complete', {
      stage: 'waiting-for-private-message', reason: 'expired', ignoredMessages: 0,
    })
  } finally {
    await f.flow.cancel?.()
    vi.useRealTimers()
  }
})

it('uses the Host private-message deadline after QR authorization', async () => {
  vi.useFakeTimers()
  const gateway = new PairingGateway()
  let publish!: (bot: { botId: string; botName: string }) => void
  gateway.pairingBot.mockReturnValueOnce(new Promise((resolve) => { publish = resolve }))
  const beginPrivateMessageWait = vi.fn(() => Date.now() + 300_000)
  const f = pairing({ scanner: 'ou_user', expireIn: 1, gateway, beginPrivateMessageWait })
  try {
    await f.expectQr()
    await vi.advanceTimersByTimeAsync(1_001)
    expect(await f.next()).toMatchObject({ state: 'scanned' })
    expect(beginPrivateMessageWait).not.toHaveBeenCalled()
    publish({ botId: 'ou_bot', botName: 'Test bot' })
    await vi.advanceTimersByTimeAsync(0)
    expect(beginPrivateMessageWait).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(299_999)
    expect(await f.next()).toMatchObject({ state: 'scanned', hint: expect.stringContaining(waitForMessageHint) })
    await vi.advanceTimersByTimeAsync(1)
    expect(await f.next()).toMatchObject({ state: 'expired' })
  } finally {
    publish({ botId: 'ou_bot', botName: 'Test bot' })
    await f.flow.cancel?.()
    vi.useRealTimers()
  }
})
