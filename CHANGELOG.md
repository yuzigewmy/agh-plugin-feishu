# Changelog

## 0.1.13

- Publish under the `@yuzigewmy` package scope and authorize the
  repository owner to submit this release to the AGH market.

## 0.1.12

- Update the bundled WebSocket dependency to `ws` 8.23.0 to address CVE-2026-140009.

## 0.1.11

- Start a fresh private-message wait after Feishu or Lark publishes the bot, with the deadline owned by a compatible Harness.
- Use up to ten prior public texts from the same group or topic when the app has the required history permission. Recheck the group's restrictions before posting a context-based answer.
- Allow only the verified binding owner to request an explicit `/deliver` attachment reply. Recheck group permission after each attachment upload before sending its message.

## 0.1.10

- Support the Harness isolated group-question lane for verified Feishu and Lark bot mentions, with internal group checks and native replies to the original message or topic.
- Request permission to receive group mentions and verify group details when authorizing a bot.

## 0.1.9

- Keep the verified scanner's first private message while bot publication is pending. Pass its text to a compatible Harness so it can admit that task after creating the private binding.
- Support Feishu and Lark native replies for authenticated messages and topic replies with the original topic preserved.
- Advertise the platform's 30 MB single-file limit to a compatible Harness.

## 0.1.8

- Advertise verified private chat discovery to the AGH channel bridge so a Feishu or Lark QR authorization can bind the verified chat to the session.

## 0.1.7

- Preserve the verified scanner's first private message while the temporary Feishu or Lark connection verifies bot readiness. Complete binding only after the bot is confirmed active.

## 0.1.6

- Deliver AGH attachments with available bytes to Feishu and Lark as native images, MP4 videos, Opus voice messages or downloadable files. Keep a text fallback when AGH cannot provide attachment bytes.
- Reuse the same send UUID when retrying the same attachment and cancel delivery when the owning connection retires during upload.

## 0.1.5

- Finish binding after the first ordinary private message from the verified scanner or published app creator.
- Open the pairing socket before checking publication and keep it available while the operator enables events and publishes the bot.
- Ignore messages from before authorization and prevent a retry of the binding message from starting a task.

## 0.1.4

- Add Feishu and Lark bot onboarding through the official device registration SDK, with one-time confirmation in a private message.
- Restrict scanned connections to the verified sender and DM, and consume the confirmation without storing it in conversation history.
- Require a channel-onboarding-capable AGH host with Extension API ^5.26.0.

## Native questions and approvals (unreleased)

- Requires Extension API ^5.15.0 for authenticated native question submission and managed-session interaction routing.
- Adds bounded native question forms, approval choices and settled card updates. Long answers retain an AGH Web fallback.
- Keeps verified send context for card edits after reconnect.
- Fix native selector cards rejected by Feishu JSON 2.0 (API 230099): use `placeholder` rather than the input-only `label` property for single/multi selectors. Text input labels remain unchanged.

## Unreleased

- Convert card callback timestamps from Feishu's microseconds to milliseconds before reporting the click time.
- Preserve line breaks and tabs in incoming text messages instead of silently rejecting multiline prompts; identifier validation remains strict.

- Quoted replies: the quoted message id (`parent_id`) is reported as `quotedMessageId`.
- Markdown: text is sent as a `post` message with one `md` element instead of plain text.
- Cards: card blocks are sent as interactive cards with buttons; clicks arrive as `card.action.trigger` over the long connection and are reported as card actions. Bound-session slot cards route through `onSlotAction`.
- Declares `card` capability and the `cardAction` event; requires Extension API ^5.13.0. The Feishu app must enable the card callback with long-connection delivery.

## 0.1.3 — 2026-11-09

- Prepare the independent Feishu channel for Git-based AGH marketplace installation.
- Provide English/Chinese package metadata, repository links, keywords and explicit AGH/Extension API requirements.
- Commit the complete portable runtime and local icon with third-party notices.
- Keep generated SDK type mappings out of tracked files; installation requires no local AGH source tree.
- Preserve existing transport, credential, binding and attachment behavior.
