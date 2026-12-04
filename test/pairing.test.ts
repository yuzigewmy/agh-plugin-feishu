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

function pairing(options: { scanner?: string; lark?: boolean; gateway?: PairingGateway; expireIn?: number } = {}) {
  const gateway = options.gateway ?? new PairingGateway()
  const signal = new AbortController().signal
  const start = vi.spyOn(gateway, 'startPairing')
  const log = { info() {}, warn: vi.fn(), error() {} }
  const flow = beginFeishuPairing(signal, log, {
    gateway: () => gateway,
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
      })
      expect(f.gateway.ready).toBe(false)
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

it('keeps the initial socket open for publication and binds only after activation', async () => {
  const gateway = new PairingGateway()
  gateway.pairingBot.mockRejectedValueOnce(new Error('not yet published'))
  const f = pairing({ scanner: 'ou_user', gateway })
  try {
    await f.expectQr()
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({ state: 'scanned', hint: expect.stringContaining('再发布应用') })
      expect(gateway.ready).toBe(true)
    })
    const prepublication = payload('text', { text: 'Early message' })
    await gateway.emit(prepublication)
    await f.ready(5_000)
    await gateway.emit({
      ...prepublication,
      message: { ...prepublication.message, message_id: 'om_after_publication' },
    })
    await vi.waitFor(async () => {
      expect(await f.next()).toMatchObject({
        state: 'completed',
        credentials: { pairingMessageId: 'om_after_publication' },
      })
    })
  } finally {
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
