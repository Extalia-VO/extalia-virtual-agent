# Use a Native team in Discord

## Connect a personal bot

1. In **Settings → Agent profiles**, save a supervisor connection and model,
   purpose and personality. For a team, choose the configured team option, then
   set the goal and each worker's role, task, personality and models. A profile
   works across projects. A profile with an explicit connection can also run
   without a workspace.
2. Invite a dedicated bot from the [Discord Developer Portal](https://discord.com/developers/applications)
   to a test server. Give it **View Channel**, **Send Messages** and **Send
   Messages in Threads** where it should work. **Manage Webhooks** lets the bot
   create a presenter for named worker replies. With that permission omitted,
   the bot labels the worker messages itself. Keep the Interactions Endpoint URL
   unset for delivery of the selection controls over the Gateway.
3. In **Settings → Gateway & channels → Discord**, enter the bot token and the
   numeric Discord user IDs of trusted owners. To copy an ID, enable Developer
   Mode in Discord and use **Copy User ID**. Each listed person can use the
   model and select projects on this host. Give access only to trusted operators.
4. Click **Connect bot**. By default, mention the bot in a message. To accept
   ordinary messages from trusted owners, enable **Message Content Intent** for
   the bot in Discord and enable the matching option in Extalia. This applies
   across accessible channels, so keep the bot's channel permissions narrow.
5. Pick a server, search by category or channel, and choose **Assign team**.
   Select a profile and optionally a workspace and registered folder. Check
   any suggested folder before saving. A project folder sets the working
   directory. The workspace determines file and Knowledge access.

## Map a category

Use **Unassigned** or search by category. When multiple channels are still
unassigned, select **Assign unassigned channels**. Pick a team, optionally
select a workspace, and review the destination beside each checked channel.
Exact folder matching is optional. It compares the channel name to registered
folder names within the chosen workspace, ignoring leading emoji and
normalizing spacing. Ambiguous names keep the workspace default. Uncheck
any rows that should wait. If another operator has mapped one of these
channels in the meantime, the entire batch is rolled back. Refresh and
review the remaining channels.

**Needs review** includes deleted profiles and changes to workspace access
or vault ownership. Confirm the new assignment before sending work.

## Start a conversation

Mention the bot with your question in the channel or a thread. On a channel
without an assignment, select **Choose a team** and follow the private menus.
Choose a workspace or continue without a project. **Save and send** applies
the mapping to the parent channel and starts the original prompt. The picker
expires after ten minutes. A newer request from the same owner in that
conversation replaces a pending choice.

Each thread has its own history. Existing sessions keep their saved team
snapshot. Reassigning or removing the channel mapping detaches the prior
sessions from Discord and keeps their local history. Keep the host running
and session history enabled to continue saved conversations across restarts.

Everyone with access to the channel or thread can read its replies. The
Discord logo identifies that session in Extalia. Local follow-ups are not
automatically posted, but the model can use shared history in later replies.
Use a separate local conversation for confidential material. Review edits
and commands in Extalia. Never paste credentials into a channel.

## Manage conversations

Mention the bot with **!help** for a reminder, **!team** for the private
assignment menu, or **!new** to start a fresh session with the same team
on the next prompt. The last command only detaches the current thread or
channel. It leaves other histories intact and refuses to reset a busy
conversation. Commands do not spend model tokens.

## Live acceptance checklist

- Use a private test channel and a disposable project with no sensitive data.
  Check that another Discord account outside the owner list cannot start work.
- Start two threads. Confirm separate session IDs, the same team and the
  expected working folder. Restart the host and continue one thread.
- Ask the supervisor to delegate to several named workers. Compare their
  returned results against Chat. The bot should post the final answer.
  Repeat without Manage Webhooks to check the labeled fallback.
- Remove the mapping and confirm that a new prompt asks for a team. Disable
  the bot in settings to stop listening. Revoke the bot token in Discord if
  it has been exposed.
