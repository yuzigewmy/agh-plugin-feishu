import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { ChannelAuthFirstMessage, ChannelAuthFlow, ChannelAuthStartInput, ChannelAuthStep } from '@agnes/plugin-runtime/channel-contract'
import { DEFAULT_JSON_DATA_MAX_BYTES } from '@agnes/protocol'
import { registerApp } from '@larksuiteoapi/node-sdk'
import type { Domain } from './contracts.js'
import { normalize, record, required } from './events.js'
import { FeishuError } from './errors.js'
import { RealGateway, WRONG_APP_SECRET } from './gateway.js'

const LEGACY_LINK_PREFIX = 'AGH LINK '
const MAX_PAIRING_SECONDS = 300
const BOT_PUBLISH_RETRY_MS = 3_000
const EXPIRED = { state: 'expired', message: '飞书绑定已过期，请重新扫码。' } as const
const ownerIdPattern = /^ou_[A-Za-z0-9_-]{1,240}$/
const chatIdPattern = /^oc_[A-Za-z0-9_-]{1,240}$/

type VerifiedPeer = { ownerOpenId: string; ownerChatId: string }
type FirstPrivateMessage = VerifiedPeer & { pairingMessageId: string; text?: string }
type PairingGateway = Pick<RealGateway, 'startPairing' | 'pairingBot' | 'appCreator' | 'stop'>

const terminalMessages = {
  registration: '无法启动飞书授权。请刷新二维码，在飞书或 Lark 中确认授权。',
  socket: '飞书长连接未建立。请检查应用是否已启用机器人，并将事件订阅设置为使用长连接接收事件。',
  'bot-unavailable': '飞书机器人尚未启用。请在开放平台启用机器人、保存长连接事件订阅并发布应用，再重试。',
  'identity-missing': '无法核验飞书应用创建者。请为该应用开通「管理应用自身资源」权限并发布，再重试。',
  'waiting-for-private-message': '未收到已核验账号的私聊。请用扫码账号或应用创建者账号向机器人发消息，并确认已发布版本开通私聊权限和长连接消息订阅。',
}
type PairingStage = keyof typeof terminalMessages

export function scopedAccountId(appId: string, peer: VerifiedPeer & { region: Domain }): string {
  const identity = [appId, peer.region, peer.ownerOpenId, peer.ownerChatId]
  return 'feishu-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export function isFeishuPairingText(text: string): boolean {
  return text.startsWith(LEGACY_LINK_PREFIX) && /^[a-f0-9]{32}$/u.test(text.slice(LEGACY_LINK_PREFIX.length))
}

export function scopedPeer(
  credentials: Record<string, string>,
): (VerifiedPeer & { region: Domain; pairingMessageId?: string }) | undefined {
  const { ownerOpenId, ownerChatId, region, pairingMessageId } = credentials
  if (ownerOpenId === undefined && ownerChatId === undefined && region === undefined && pairingMessageId === undefined)
    return undefined
  if (
    !ownerOpenId ||
    !ownerIdPattern.test(ownerOpenId) ||
    !ownerChatId ||
    !chatIdPattern.test(ownerChatId) ||
    (region !== 'feishu' && region !== 'lark')
  )
    throw new Error('Invalid Feishu pairing credentials')
  return {
    ownerOpenId,
    ownerChatId,
    region,
    ...(pairingMessageId === undefined ? {} : { pairingMessageId: required(pairingMessageId, 512) }),
  }
}

function firstPrivateMessage(
  raw: unknown,
  appId: string,
  botId: string,
  owner: string,
  authorizedAt: number,
): FirstPrivateMessage | undefined {
  try {
    const envelope = record(raw)
    const eventAppId = envelope.header ? record(envelope.header).app_id : envelope.app_id
    if (eventAppId !== undefined && eventAppId !== appId) return
    const incoming = normalize(raw, appId, botId)
    const event = incoming?.event
    if (
      event?.chat.type !== 'dm' ||
      event.sender.userId !== owner ||
      Date.parse(event.at) < authorizedAt ||
      !chatIdPattern.test(event.chat.id) ||
      isFeishuPairingText(event.text) ||
      (!event.text && !incoming?.media.length)
    )
      return
    return {
      ownerOpenId: owner,
      ownerChatId: event.chat.id,
      pairingMessageId: event.messageId,
      ...(!incoming?.media.length && event.text ? { text: event.text } : {}),
    }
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
  log: ChannelAuthStartInput['log'],
  {
    register = registerApp,
    gateway: createGateway = () => new RealGateway(),
    beginPrivateMessageWait,
  }: { register?: typeof registerApp; gateway?(): PairingGateway; beginPrivateMessageWait?: () => number } = {},
): ChannelAuthFlow {
  const cancel = new AbortController()
  const lifetime = AbortSignal.any([cancel.signal, signal])
  const initial = deferred<ChannelAuthStep>()
  const verified = deferred<FirstPrivateMessage | undefined>()
  const progress: { step: ChannelAuthStep; lark: boolean } = { step: EXPIRED, lark: false }
  let showingQr = false
  let stage: PairingStage = 'registration'
  let ignoredMessages = 0
  let timedOut = false
  const warn = (reason: 'expired' | 'declined' | 'platform-error') =>
    log.warn('Feishu bot setup did not complete', { stage, reason, ignoredMessages })
  const expired = (): ChannelAuthStep =>
    stage === 'registration' ? EXPIRED : { state: 'expired', message: terminalMessages[stage] }
  let expiry: ReturnType<typeof setTimeout> | undefined
  const armExpiry = (remaining: number) => {
    if (expiry) clearTimeout(expiry)
    expiry = setTimeout(() => {
      timedOut = true
      cancel.abort()
    }, remaining)
    expiry.unref()
  }
  const expire = () => {
    progress.step = timedOut ? expired() : EXPIRED
    initial.resolve(progress.step)
    verified.resolve(undefined)
  }
  lifetime.addEventListener('abort', expire, { once: true })

  const work = (async () => {
    try {
      lifetime.throwIfAborted()
      const result = await register({
        signal: lifetime,
        source: 'agnes-harness',
        appPreset: { name: 'Agnes Harness' },
        addons: {
          preset: false,
          scopes: {
            tenant: [
              'im:message.p2p_msg:readonly',
              'im:message.group_at_msg:readonly',
              'im:chat:read',
              'im:message:send_as_bot',
              'im:message:update',
              'im:resource',
              'application:application:self_manage',
            ],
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
          armExpiry(remaining)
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
        (user?.open_id && !ownerIdPattern.test(user.open_id))
      )
        throw new Error('Incomplete Feishu registration')
      // Once authorized, the Host owns the setup deadline and grants the verified DM window.
      if (beginPrivateMessageWait && expiry) {
        clearTimeout(expiry)
        expiry = undefined
      }
      const region = user?.tenant_brand === 'lark' || progress.lark ? 'lark' : 'feishu'
      const authorizedAt = Date.now()
      stage = 'socket'
      progress.step = { state: 'scanned', hint: '正在打开已授权飞书机器人的长连接…' }
      const gateway = createGateway()
      let owner = user?.open_id
      let bot: Awaited<ReturnType<PairingGateway['pairingBot']>> | undefined
      let earlyMessage: FirstPrivateMessage | undefined
      let peer: FirstPrivateMessage | undefined
      try {
        // The developer console needs a live socket before it will save long-connection delivery.
        await gateway.startPairing(
          { appId, appSecret },
          region,
          async (raw) => {
            if (lifetime.aborted || !owner) return
            const waiting = stage === 'waiting-for-private-message'
            const match = firstPrivateMessage(raw, appId, bot?.botId ?? '', owner, authorizedAt)
            if (!match) {
              ignoredMessages = Math.min(ignoredMessages + 1, 999)
              return
            }
            // Retain verified proof while Feishu's published bot state catches up.
            if (waiting) verified.resolve(match)
            else earlyMessage ??= match
          },
          lifetime,
        )
        lifetime.throwIfAborted()
        stage = 'bot-unavailable'
        while (!bot) {
          try {
            bot = await gateway.pairingBot()
          } catch (error) {
            lifetime.throwIfAborted()
            if (error instanceof FeishuError && error.reason === 'API' && error.status === WRONG_APP_SECRET) throw error
            progress.step = {
              state: 'scanned',
              hint: '长连接已打开。请在飞书开放平台启用机器人、保存「使用长连接接收事件」和消息订阅，再发布应用。',
            }
            await wait(BOT_PUBLISH_RETRY_MS, undefined, { signal: lifetime })
          }
        }
        lifetime.throwIfAborted()
        if (!owner) {
          stage = 'identity-missing'
          owner = await gateway.appCreator()
          lifetime.throwIfAborted()
          if (!ownerIdPattern.test(owner)) throw new FeishuError('APP_CREATOR')
        }
        stage = 'waiting-for-private-message'
        if (beginPrivateMessageWait) armExpiry(beginPrivateMessageWait() - Date.now())
        const platform = region === 'lark' ? 'Lark' : '飞书'
        const host = region === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'
        const name = bot.botName ? `「${bot.botName}」` : '刚授权的机器人'
        progress.step = {
          state: 'scanned',
          hint: `请在${platform}打开${name}（https://${host}/client/bot/open?appId=${appId}），发送一条普通私聊消息完成绑定。请在绑定后发送附件。`,
        }
        peer = earlyMessage ?? await verified.promise
      } finally {
        await gateway.stop()
      }
      if (peer && !lifetime.aborted) {
        const { text, ...verifiedPeer } = peer
        const firstMessage: ChannelAuthFirstMessage | undefined = text
          ? {
              messageId: verifiedPeer.pairingMessageId,
              userId: verifiedPeer.ownerOpenId,
              chatId: verifiedPeer.ownerChatId,
              content: [{ type: 'text', text }],
            }
          : undefined
        progress.step = {
          state: 'completed',
          credentials: { appId, appSecret, ...verifiedPeer, region },
          accountMeta: { accountId: scopedAccountId(appId, { ...verifiedPeer, region }) },
          ...(firstMessage && Buffer.byteLength(JSON.stringify(firstMessage)) <= DEFAULT_JSON_DATA_MAX_BYTES
            ? { firstMessage }
            : {}),
        }
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'expired_token') timedOut = true
      if (timedOut) progress.step = expired()
      else if (lifetime.aborted) progress.step = EXPIRED
      else {
        warn(code === 'access_denied' ? 'declined' : 'platform-error')
        progress.step = {
          state: 'failed',
          code: `feishu-${stage}`,
          message: code === 'access_denied' ? '飞书授权已拒绝。请刷新二维码并确认授权。' : terminalMessages[stage],
        }
      }
      initial.resolve(progress.step)
    } finally {
      if (timedOut) warn('expired')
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
