# ADR 0102 — Native team selection and Discord channel ownership

**Status** Implemented locally in 0.4.390. Live Discord acceptance remains open.

## Decision

First-run Native setup tests the connection and saves an explicit lead model. The
first prompt can create an unassigned session. The ordinary Native runtime owns
that session and the Office character even when no folders have been granted.

An explicit session choice, including a Discord channel assignment, takes
precedence over the registered folder preset, followed by the workspace default.
Each new session snapshots the resolved operating profile. A preset carries no
workspace grants. Workspace privacy changes switch Knowledge destinations and
retain the original notes in place. Reserved private vaults cannot be reassigned
to another workspace through ordinary settings or restore.

## Discord authority

The same Desktop or Bridge host that owns Native sessions runs a single optional
Discord WebSocket. Only a local administrator may save a bot token and designate
trusted Discord owner IDs. A trusted owner can select any eligible Native workspace
in this host and disclose results to the conversation. Restrict both the owner
list and the bot's server/channel membership accordingly. This is a personal bot
with account-wide owner access. It does not grant a server role access to Extalia.

The chat-specific tables in Gateway SQLite extend [ADR 0098](0098-universal-gateway-and-autonomous-reports.md).
They support an unassigned destination and an explicit team, separate from the
workspace-only schedule/report routes. Bot tokens live in the existing host secret
store. Gateway message IDs are claimed before admission. A crash may require the
owner to resend a prompt with a new message ID. Duplicate events do not rerun it.
Only trusted human messages and their own temporary component selections can
initiate a turn. Unconfirmed prompts stay in bounded memory. Profiles and folder
names are presented in ephemeral responses, and selection values are indices.

The durable identity is the bot, server, parent channel and channel or thread ID.
Changing the assignment invalidates its session bindings. Every submission
rechecks the registered folder, profile, vault and file grants. Each Discord turn
has its own local approval grants. External interactions cannot approve tools.
Local prompts do not trigger Discord output. Local and remote messages in the
same session share model history, so use a separate local session for private work.

For a remotely initiated turn only, actual worker results and meeting
contributions can use a channel webhook. The bot handles the final result and
relays worker messages with labels when webhook permissions are missing.
Responses are sanitized, mention-disabled, capped and split before transmission.
Unknown delivery outcomes are not retried automatically. The live chat path
does not replay missed turns from the schedule outbox. No public receiver,
second host, runtime adapter, model or new service dependency is required.

## Connector boundaries

Discord and [Telegram](../getting-started/telegram.md) share the Native
submission path. Each provider owns its own secrets, mapping revisions,
conversation bindings and replay cursor or message IDs. Admission correlates
a single host-created request with the approved profile, workspace, target
and current grants. Recheck the origin, bound session and grants before each
queued delivery. A reset detaches the current conversation without deleting
local transcripts. A mapping change invalidates every affected binding.
Discord category assignment takes an explicit list of unassigned channels,
validates fresh server membership, and commits all rows in one transaction.
A conflict leaves every mapping unchanged.

Telegram runs one outbound long poll per configured host. Only trusted
senders in a locally assigned chat may invoke the team. Groups require
explicitly addressed commands. The local settings screen owns team and
folder selection so a shared chat cannot enumerate the host's projects.
Telegram displays worker labels under the connected bot's identity.

[WhatsApp Business](../getting-started/whatsapp.md) follows
[ADR 0101](0101-whatsapp-conditional-monitoring-adapter.md). A single
disabled-by-default monitor handles a bounded report signal for one workspace
and one recipient. The monitor uses Graph v25.0 and a separate, narrow
loopback callback. It has no interactive session capability. It does not
change the general report fanout defaults. An eligible operator supplies
HTTPS termination and restricts forwarding to the documented callback only.
Neither a provider acceptance ID nor a synthetic test establishes handset
delivery, country eligibility, consent documentation or actual billing.

## Verification

`packages/host/test/discordChat.test.ts` uses the real Native host, disposable
folders and database, and simulated Discord and inference transports. It covers
first-message selection, category and folder matching, five named delegates,
bot fallback, mention filtering, deduplication, restart, stale profiles,
revocation and transport recovery. See the [operator guide](../getting-started/discord.md)
for the separate live check.
