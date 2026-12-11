# AGH Feishu channel

English | [简体中文](README.zh-CN.md)

![Feishu](assets/feishu.png)

`@yuzigewmy/channel-feishu` **0.1.13**. Feishu and Lark WebSocket channel using the AGH channel bridge.

## Requirements

AGH contract version >=0.1.0 **with the unified channel bridge and Extension API ^5.26.0**, and Node.js >=24.10. The AGH contract version alone does not establish channel-bridge support; the plugin API range is checked during installation. This is an independent plugin, not a bundled Assistant runtime.

## Install

Once listed, install through **Plugins → Market** and review its permissions. The Git source below follows the fork's `main` branch. To pin an install, replace `main` with the full commit SHA.

```sh
agh plugins add git:https://github.com/yuzigewmy/agh-plugin-feishu.git#main
```

Release commits include the complete `dist/` runtime, local icon and third-party notices; consumers do not need npm install or a sibling AGH checkout. A `.tgz` archive can also be installed from **Plugins → Add plugin**. Inspect the requested network, credential, storage and managed-service capabilities before trusting and enabling it.

## Bind a Feishu or Lark bot

On an AGH build with bot onboarding in **Channels**, choose **Feishu → Bind bot** and complete the native approval. Scan the platform QR code to authorize a bot application. Choose a new bot for a new connection, or choose the same original bot if AGH offers reauthorization. If the bot is awaiting publication, keep the setup open. In Feishu Open Platform, enable the bot, save long-connection delivery for `im.message.receive_v1`, and publish the app. Some tenants require administrator approval.

Open the bot shown in the setup prompt and send an ordinary private text message to finish binding. Use the account that scanned the QR code. If Feishu omits the scanner's identity, the app's verified creator sends the message instead. That fallback uses the app's **Manage app resources** permission. Compatible Harness builds open the new conversation and use that first text as the first task. The **Enter conversation** link remains available in Channels. Send attachments after binding.

On a compatible Harness, add the bound bot to an internal group and mention it with a text question. The bot replies to the source message or topic. Existing apps must grant `im:message.group_at_msg:readonly` and `im:chat:read` and publish the change for group questions to work.

The app can use recent public group or topic text when it has the approved group history and message read permissions. The binding owner can mention the bot with `/deliver` and one full AGH deliverable filename per line to send those registered originals to the group. Restricted groups prevent sharing files from the private conversation.

Existing administrator-configured applications can continue using the public AGH extension APIs with saved App ID and App Secret, the correct Feishu/Lark region and a published app with long-connection messaging enabled. The host owns authorization, credentials, session routing and lifecycle. See the [Chinese guide](README.zh-CN.md) for platform setup, attachments and supported features.

An administrator-configured app with group history permissions can page through a verified internal group's messages or a specific topic once the AGH group attachment allows history reads. Group history returns ordinary messages and topic roots. Read a specific topic to retrieve its replies.

AGH conversation attachments with available bytes are delivered to the bound chat as native images, MP4 videos, Opus voice messages or downloadable files. Media upload requires the app's existing `im:resource` permission. For attachments whose bytes AGH cannot provide, the chat shows a prompt to open the file in AGH.

## Development

The committed runtime is usable without development dependencies. For a source build use Node.js 24.20.0 and `npm ci --ignore-scripts`, then `npm run build`. To typecheck and test, first build the matching [AGH source](https://github.com/AgnesAI-Labs/agnes-harness) with its documented toolchain, set `AGH_SOURCE` to that checkout, and run:

```sh
npm run prepareSdk
npm run typecheck
npm test
npm run build
```

`prepareSdk` generates ignored local SDK links and `tsconfig.local.json`. Never commit local type mappings, credentials, account exports or machine configuration. Review the rebuilt `dist/` and `NOTICE` before committing a release. Keep package, provider and channel manifest versions aligned, then create a matching `vX.Y.Z` tag.

## Validation and license

See [VALIDATION.md](VALIDATION.md) for executed checks and untested environments, [CHANGELOG.md](CHANGELOG.md) for release changes, and [PROVENANCE.md](PROVENANCE.md) for source and icon attribution. Windows has been exercised locally; macOS/Linux and platform-account coverage are described in the validation record, not implied by pure JavaScript packaging.

Apache-2.0. Bundled dependency licenses are retained in [NOTICE](NOTICE). Platform trademarks belong to their respective owners; this independent adapter is not an endorsement by Feishu.

Card callbacks receive `{}` after entering an in-memory queue. This acknowledges transport only, not backend acceptance. If the process crashes before acceptance, the user must retry; a card is shown closed only after backend success. Native text and custom-answer fields allow at most 1,000 characters; use the authenticated AGH link shown on the card for longer answers.

Send `/help` in a private chat to see the assistant controls.
