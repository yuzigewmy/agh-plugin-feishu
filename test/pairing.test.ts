import { expect, it, vi } from 'vitest'
import { beginFeishuPairing, scopedAccountId } from '../src/pairing.js'
import { FakeGateway, payload } from './helpers.js'

const account = { client_id: 'cli_test', client_secret: 'test-app-secret' }
const qrInfo = { url: 'https://open.feishu.cn/page/example', expireIn: 600 }

async function pairing(scanner?: string, lark = false) {
  const gateway = new FakeGateway()
  const signal = new AbortController().signal
  const start = vi.spyOn(gateway, 'start')
  const flow = beginFeishuPairing(signal, {
    gateway: () => gateway,
    async register(options) {
      options.onQRCodeReady(qrInfo)
      if (lark) options.onStatusChange?.({ status: 'domain_switched' })
      return { ...account, ...(scanner ? { user_info: { open_id: scanner } } : {}) }
    },
  })
  expect(await flow.next(signal)).toMatchObject({ state: 'qr', qrPayload: qrInfo.url })
  const challenge = await vi.waitFor(async () => {
    const step = await flow.next(signal)
    expect(step).toMatchObject({ state: 'scanned', hint: expect.stringMatching(/AGH LINK [a-f0-9]{32}$/) })
    return (step as { hint: string }).hint.match(/AGH LINK [a-f0-9]{32}$/)![0]
  })
  return { flow, challenge, gateway, signal, start }
}

it('accepts only exact private proof from the Feishu scan authorizer, then closes the temporary socket', async () => {
  const { flow, gateway, challenge, signal } = await pairing('ou_user')
  try {
    const valid = payload('text', { text: challenge })
    await gateway.emit(payload('text', { text: challenge }, true))
    await gateway.emit(payload())
    await gateway.emit({ app_id: 'cli_different', ...valid })
    await gateway.emit({ ...valid, sender: { ...valid.sender, sender_id: { open_id: 'ou_other' } } })
    await gateway.emit({ ...valid, sender: { ...valid.sender, sender_type: 'app' } })
    expect(await flow.next(signal)).toMatchObject({ state: 'scanned' })
    expect(gateway.sent).toEqual([])
    await gateway.emit(valid)
    await vi.waitFor(async () => {
      expect(await flow.next(signal)).toEqual({
        state: 'completed',
        credentials: {
          appId: account.client_id,
          appSecret: account.client_secret,
          ownerOpenId: 'ou_user',
          ownerChatId: 'oc_chat',
          region: 'feishu',
        },
        accountMeta: {
          accountId: scopedAccountId(account.client_id, {
            ownerOpenId: 'ou_user', ownerChatId: 'oc_chat', region: 'feishu',
          }),
        },
      })
      expect(gateway.ready).toBe(false)
    })
  } finally {
    await flow.cancel?.()
  }
})

it('requires a private one-time challenge even when Lark omits the scanner identity', async () => {
  const { flow, gateway, challenge, signal, start } = await pairing(undefined, true)
  try {
    expect(start.mock.calls[0]?.[1]).toBe('lark')
    await gateway.emit(payload())
    expect(await flow.next(signal)).toMatchObject({
      state: 'scanned',
      hint: expect.stringContaining('https://applink.larksuite.com/client/bot/open?appId=cli_test'),
    })
    await gateway.emit(payload('text', { text: challenge }))
    await vi.waitFor(async () => {
      expect(await flow.next(signal)).toMatchObject({
        state: 'completed',
        credentials: { ownerOpenId: 'ou_user', ownerChatId: 'oc_chat', region: 'lark' },
      })
    })
  } finally {
    await flow.cancel?.()
  }
})

it('does not accept a late socket event after cancellation', async () => {
  const { flow, gateway, challenge, signal } = await pairing('ou_user')
  await flow.cancel?.()
  expect(gateway.ready).toBe(false)
  await gateway.emit(payload('text', { text: challenge }))
  expect(await flow.next(signal)).toMatchObject({ state: 'expired' })
})

it('rejects a verification URL outside the Feishu and Lark domains', async () => {
  const signal = new AbortController().signal
  const gateway = vi.fn(() => new FakeGateway())
  const flow = beginFeishuPairing(signal, {
    gateway,
    async register(options) {
      options.onQRCodeReady({ ...qrInfo, url: 'https://feishu.cn.attacker.invalid/scan' })
      return account
    },
  })
  expect(await flow.next(signal)).toMatchObject({ state: 'failed' })
  expect(gateway).not.toHaveBeenCalled()
})

it('expires a timed-out private proof and retires its socket', async () => {
  vi.useFakeTimers()
  const signal = new AbortController().signal
  const gateway = new FakeGateway()
  const flow = beginFeishuPairing(signal, {
    gateway: () => gateway,
    async register(options) {
      options.onQRCodeReady({ ...qrInfo, expireIn: 1 })
      return account
    },
  })
  try {
    expect(await flow.next(signal)).toMatchObject({ state: 'qr' })
    await vi.advanceTimersByTimeAsync(1001)
    expect(await flow.next(signal)).toMatchObject({ state: 'expired' })
    expect(gateway.ready).toBe(false)
  } finally {
    await flow.cancel?.()
    vi.useRealTimers()
  }
})
