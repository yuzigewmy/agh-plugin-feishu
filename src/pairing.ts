import { createHash, randomBytes } from 'node:crypto'
import type { ChannelAuthFlow, ChannelAuthStep } from '@agnes/plugin-runtime/channel-contract'
import { registerApp } from '@larksuiteoapi/node-sdk'
import type { Domain, Gateway } from './contracts.js'
import { record } from './events.js'
import { RealGateway } from './gateway.js'

const LINK_PREFIX = 'AGH LINK '
const MAX_PAIRING_SECONDS = 300
const EXPIRED = { state: 'expired', message: 'Feishu pairing expired. Start a new scan.' } as const
const ownerIdPattern = /^ou_[A-Za-z0-9_-]{1,240}$/
const chatIdPattern = /^oc_[A-Za-z0-9_-]{1,240}$/

type VerifiedPeer = { ownerOpenId: string; ownerChatId: string }

export function scopedAccountId(appId: string, peer: VerifiedPeer & { region: Domain }): string {
  const identity = [appId, peer.region, peer.ownerOpenId, peer.ownerChatId]
  return 'feishu-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export function isFeishuPairingText(text: string): boolean {
  return text.startsWith(LINK_PREFIX) && /^[a-f0-9]{32}$/u.test(text.slice(LINK_PREFIX.length))
}

export function scopedPeer(credentials: Record<string, string>): (VerifiedPeer & { region: Domain }) | undefined {
  const { ownerOpenId, ownerChatId, region } = credentials
  if (ownerOpenId === undefined && ownerChatId === undefined && region === undefined) return undefined
  if (
    !ownerOpenId ||
    !ownerIdPattern.test(ownerOpenId) ||
    !ownerChatId ||
    !chatIdPattern.test(ownerChatId) ||
    (region !== 'feishu' && region !== 'lark')
  )
    throw new Error('Invalid Feishu pairing credentials')
  return { ownerOpenId, ownerChatId, region }
}

function privateProof(raw: unknown, appId: string, challenge: string, scanner?: string): VerifiedPeer | undefined {
  try {
    const envelope = record(raw)
    const event = record(envelope.event ?? envelope)
    const eventAppId = envelope.header ? record(envelope.header).app_id : envelope.app_id
    if (eventAppId !== undefined && eventAppId !== appId) return
    const message = record(event.message)
    const sender = record(event.sender)
    if (message.chat_type !== 'p2p' || message.message_type !== 'text' || sender.sender_type !== 'user') return
    const ownerOpenId = record(sender.sender_id).open_id
    const ownerChatId = message.chat_id
    if (
      typeof ownerOpenId !== 'string' ||
      !ownerIdPattern.test(ownerOpenId) ||
      (scanner !== undefined && ownerOpenId !== scanner) ||
      typeof ownerChatId !== 'string' ||
      !chatIdPattern.test(ownerChatId) ||
      typeof message.content !== 'string' ||
      message.content.length > 256 ||
      record(JSON.parse(message.content)).text !== challenge
    )
      return
    return { ownerOpenId, ownerChatId }
  } catch {
    return undefined
  }
}

function qrPayload(value: string): string {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    (url.hostname !== 'feishu.cn' &&
      !url.hostname.endsWith('.feishu.cn') &&
      url.hostname !== 'larksuite.com' &&
      !url.hostname.endsWith('.larksuite.com'))
  )
    throw new Error('Invalid Feishu QR address')
  return url.href
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

export function beginFeishuPairing(
  signal: AbortSignal,
  deps: { register: typeof registerApp; gateway(): Pick<Gateway, 'start' | 'stop'> } = {
    register: registerApp,
    gateway: () => new RealGateway(),
  },
): ChannelAuthFlow {
  const cancel = new AbortController()
  const lifetime = AbortSignal.any([cancel.signal, signal])
  const initial = deferred<ChannelAuthStep>()
  const verified = deferred<VerifiedPeer | undefined>()
  const progress: { step: ChannelAuthStep; lark: boolean } = { step: EXPIRED, lark: false }
  let showingQr = false
  let expiry: ReturnType<typeof setTimeout> | undefined
  const expire = () => {
    initial.resolve(EXPIRED)
    verified.resolve(undefined)
    progress.step = EXPIRED
  }
  lifetime.addEventListener('abort', expire, { once: true })

  const work = (async () => {
    try {
      lifetime.throwIfAborted()
      const result = await deps.register({
        signal: lifetime,
        source: 'agnes-harness',
        appPreset: { name: 'Agnes Harness' },
        addons: {
          preset: false,
          scopes: {
            tenant: ['im:message.p2p_msg:readonly', 'im:message:send_as_bot', 'im:message:update', 'im:resource'],
          },
          events: { items: { tenant: ['im.message.receive_v1'] } },
          callbacks: { items: ['card.action.trigger'] },
        },
        onStatusChange({ status }) {
          if (status === 'domain_switched') progress.lark = true
        },
        onQRCodeReady({ url, expireIn }) {
          lifetime.throwIfAborted()
          if (!Number.isFinite(expireIn) || expireIn <= 0) throw new Error('Invalid Feishu QR lifetime')
          const qr = qrPayload(url)
          const remaining = Math.min(MAX_PAIRING_SECONDS, expireIn) * 1000
          expiry = setTimeout(() => cancel.abort(), remaining)
          expiry.unref()
          progress.step = { state: 'qr', qrPayload: qr, expiresAt: new Date(Date.now() + remaining).toISOString() }
          initial.resolve(progress.step)
        },
      })
      lifetime.throwIfAborted()
      const { client_id: appId, client_secret: appSecret, user_info: user } = result
      if (
        progress.step.state !== 'qr' ||
        typeof appId !== 'string' ||
        !/^cli_[A-Za-z0-9_-]{1,240}$/.test(appId) ||
        typeof appSecret !== 'string' ||
        !appSecret ||
        appSecret.length > 4096 ||
        (user?.open_id !== undefined && !ownerIdPattern.test(user.open_id))
      )
        throw new Error('Incomplete Feishu registration')
      const region = user?.tenant_brand === 'lark' || progress.lark ? 'lark' : 'feishu'
      const challenge = `${LINK_PREFIX}${randomBytes(16).toString('hex')}`
      progress.step = { state: 'scanned', hint: 'Connecting to the authorized bot…' }
      const gateway = deps.gateway()
      let peer: VerifiedPeer | undefined
      try {
        const bot = await gateway.start(
          { appId, appSecret },
          region,
          async (raw) => {
            if (lifetime.aborted) return
            const match = privateProof(raw, appId, challenge, user?.open_id)
            if (match) verified.resolve(match)
          },
          lifetime,
          async () => {},
        )
        lifetime.throwIfAborted()
        const platform = region === 'lark' ? 'Lark' : 'Feishu'
        const host = region === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'
        const name = bot.botName ? `“${bot.botName}”` : 'the bot you authorized'
        progress.step = {
          state: 'scanned',
          hint: `Open ${name} in ${platform} (https://${host}/client/bot/open?appId=${appId}) and send this exact text in a private message: ${challenge}`,
        }
        peer = await verified.promise
      } finally {
        await gateway.stop()
      }
      if (peer && !lifetime.aborted)
        progress.step = {
          state: 'completed',
          credentials: { appId, appSecret, ...peer, region },
          accountMeta: { accountId: scopedAccountId(appId, { ...peer, region }) },
        }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      progress.step =
        lifetime.aborted || code === 'expired_token'
          ? EXPIRED
          : {
              state: 'failed',
              code: 'feishu-pairing-failed',
              message:
                code === 'access_denied'
                  ? 'Feishu authorization was declined.'
                  : 'Feishu pairing failed. Check that the app is published and its bot and long connection are enabled.',
            }
      initial.resolve(progress.step)
    } finally {
      if (expiry) clearTimeout(expiry)
      lifetime.removeEventListener('abort', expire)
    }
  })()

  return {
    async next(stepSignal) {
      stepSignal.throwIfAborted()
      if (showingQr) return progress.step
      const first = await initial.promise
      stepSignal.throwIfAborted()
      showingQr = true
      return first
    },
    async cancel() {
      cancel.abort()
      progress.step = EXPIRED
      await work
    },
  }
}
