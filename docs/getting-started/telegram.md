# Telegram team chat

Connect a dedicated bot to a running Extalia host. The host makes outbound [Telegram Bot API](https://core.telegram.org/bots/api#getupdates) requests. No public listener or inbound port is needed.

## Connect and assign

1. Configure a Native model and save an agent profile. A profile can be a single agent or a team.
2. Create a dedicated bot with [BotFather](https://core.telegram.org/bots/features#botfather). Keep group privacy mode enabled. Use a bot with no active webhook and no other polling client.
3. In **Settings → Gateway & channels → Telegram**, paste the token and enter the numeric Telegram user IDs of the trusted owners. Enter user IDs, not usernames, group IDs or phone numbers. Each trusted owner can run tasks in assigned chats where they can post.
4. Send `/start` privately. For a group or forum, add the bot, allow it to send messages and send `/start@ExampleBot` using your bot’s username. Refresh the Telegram settings. The directory shows chats reached by an addressed message from a trusted owner.
5. Verify the chat title and numeric ID, then assign its profile. Choose **Chat without a project** or a Native workspace with an optional registered folder. Confirm the audience before saving. Every person with access to that chat can see the replies, including results from isolated workspaces. Isolation controls Knowledge access inside Extalia.
6. Send the prompt again. The bot never lists the local workspace directory in the group. Each forum topic inherits the assignment and uses its own Extalia history.

| Action | Private chat | Group or forum |
| --- | --- | --- |
| Start a task | Plain text or `/ask Review the plan` | `/ask@ExampleBot Review the plan` |
| Check availability | `/status` | `/status@ExampleBot` |
| Start fresh on the next prompt | `/new` | `/new@ExampleBot` |
| Show help | `/help` | `/help@ExampleBot` |

The supervisor replies as the bot. Completed worker contributions use their actual team names as text labels. Look for the Telegram paper plane in Chat and Office. Review and approve any tool requests in Extalia. Local follow-ups stay local.

## Behavior and recovery

- Only addressed, current text from trusted senders starts work. Forwarded, edited, anonymous, bot or channel messages and attachments cannot run a prompt. Messages over five minutes old are ignored. Send a fresh prompt after assigning a chat or restarting a disconnected host.
- The host records the next update ID before admission to prevent replay of paid work. An interruption in that interval can leave a message unanswered. Check the session before resending. Ambiguous send timeouts are never retried automatically.
- A new assignment starts a new conversation. `/new` detaches only the current idle topic or chat. Old sessions stay in Extalia. A workspace boundary change requires review before reuse.
- Disable the bot to stop polling. Its credential remains in the host secret store so it can be re-enabled. Switching bots clears the previous chat directory and assignments. Revoke a compromised token through BotFather.
- An active webhook or competing poller blocks the connector. Extalia never deletes another service’s webhook. Use a separate bot, or resolve the conflict and reconnect.

## Verify with a test bot

Use an isolated test workspace, two forum topics and a second user outside the trusted list. Confirm that only the trusted sender can discover and use the group. Check that both topics have different session IDs, only the requesting topic receives the reply and restarting the host preserves the binding. Remove the mapping mid-task and verify no further replies are sent to that chat. Simulated transport tests do not verify a live Telegram account.
