# Observe as the project supervisor console

[Roadmap #172](https://github.com/Extalia-VO/extalia-virtual-agent/issues/172) · Stage 0 · [#171](https://github.com/Extalia-VO/extalia-virtual-agent/issues/171) · [Observe milestone](https://github.com/Extalia-VO/extalia-virtual-agent/milestone/9)

## One goal, one accountable conversation

A user selects a project and explicitly pins a capable supervisor, for example a
managed Codex session. Observe shows the project, owner, destination and allowed
actions above the composer. Inspecting a worker in Office or Observe must keep
the prompt addressed to the pinned supervisor. A separate direct reply names
its recipient and requires an exact, verified transport. If the owner disappears,
preserve the draft and offer reconnection or an explicit handoff.

For example, a user asks for a timeline. The supervisor asks a reader to locate
events, then assigns a writer a scoped worktree and an independent reviewer the
resulting revision. The reader can answer a schema question. Only the user can
expand write access. The final response links the revision, test evidence,
unresolved concerns and an optional Knowledge proposal.

## Prompt pinning pilot (#174)

In Observe, choose a watched conversation in a linked workspace and use
**Pin prompt here**. Inside that workspace the main composer and its prompt
queue stay with the named conversation while you inspect another transcript.
Input requests and inspector controls still belong to the inspected session.
Use **Open pinned session** to read the reply. **Unpin** restores the selected
conversation’s composer and its own draft.

### Office and Chat continuity (#181)

Opening an observed lead in the Office session dialog or inspecting an observed
session in Chat uses the same project pin. The banner names the recipient.
The transcript, native queue, approval cards and inspector remain with the
inspected session. The managed Office dock and managed Chat sessions continue
to use their own targets. Selecting a different project never changes its pin.

Use **Unpin** to return to the inspected conversation. A missing pinned
recipient suppresses the primary composer until recovery or explicit unpin.
Queued attachment drafts stay in memory for their original recipient when
switching pages. Acknowledged sends clear only the submitted files. Closing
the client discards unsent files.

The client remembers the pin in memory for the current host, profile and
workspace. Reloading or opening a separate tab starts without that preference.
A paused, missing or changed owner blocks the pinned composer until the same
identity is available again or the user unpins it. Host queue checks still
determine whether a message can be sent. The pin confers no additional access.
Durable cross-tab supervisor ownership, handoff and autonomous dispatch remain
separate work under #172.

## Delegation tree

In the Observe or Chat inspector, choose **Delegation tree** to see the inspected
session’s supervisor and nested workers in spawn order. Choose a worker to read
its activity or **By status** to group work by progress. A pinned prompt in a
different conversation does not change the root of this tree.

Select the supervisor row to fold or expand the tree. The ring counts successful
worker invocations out of all reported worker invocations in this session.
Tool calls never count as workers. The tree preserves spawn order and shows
the caller by name beyond three levels of indentation. Choosing a worker and
switching views keeps the same worker selected.

A worker's model comes from its spawn event. Its runtime comes from activity
attributed to that invocation in this session. Missing runtime labels stay
blank. A named external connector call can appear as a dashed **Tool call**
under its caller. Its status describes the request only. A successful request
does not prove that an external worker ran or finished. The tree neither
sends prompts nor starts applications.

## Ownership and admission

Follow [Observe v1](prd-observed-agent-control.md) and
[the runtime boundary](../architecture/runtime-adapters.md).

| Member target | Owner | Stage 0 behaviour |
| --- | --- | --- |
| Missing or explicit `native` | Extalia Native | Existing team model, scope and approval rules |
| `managed-runtime` with runtimeId | Host-managed adapter instance | Reject before Native dispatch |
| `observed-session` with sessionId | Existing external application | Reject as a team worker. Existing exact-session replies remain separate |

An installed command, visible transcript, past success or model name grants no
authority. Reject malformed and ambiguous targets. Keep legacy rosters unchanged.
Do not enable new targets until every path that reads, edits, exports or restores
a team preserves the binding. Older clients may discard unknown fields. Negotiate
support before sharing a non-Native roster with any client.

## Managed send boundary (#177)

The [dispatch intent](../../packages/protocol/schemas/managed-dispatch-intent.schema.json)
identifies one prompt, attempt and target using canonical IDs. Use an explicit
identity mapping for existing host or vendor IDs. A valid intent alone has no
authority. The host must supply a managed worker binding, a current grant for
the exact intent, the matching policy and configuration, a ready transport and
an active worker lease for the same mission, task and session.

The host checks the payload digest and records an unknown receipt before
calling the driver. It checks authority again after that commit. If permission
was revoked, the driver receives nothing. If the driver loses its response,
the lease expires or the binding changes while sending, the receipt remains
unknown. Reopening the ledger must never resend it. A positive acknowledgment
only confirms handoff. Task completion still needs independent evidence.

This is a host API for managed adapters. No Bridge endpoint, renderer action
or observed conversation is authorized to mint grants. Keep external team
targets disabled pending Mission integration, provider-specific reconciliation
and conformance testing. In particular, the composer pin cannot confer a lease.

### Addressed Mission messages (#188)

The host can bind an assignment, question, answer or review to a single
managed dispatch grant. The message ID is the dispatch idempotency key.
The recipient is the exact session in that intent. An assignment must
come from the current supervisor. Messages between two other members
require a directional route. Viewing the discussion or mentioning an
agent in text does not authorize a send.

The host supplies current membership, generation, source access, an
unexpired grant, a turn/time/cost reservation and the unresolved question
limit. The dispatcher checks that authority before and after reserving
and again before confirming a handoff. Withdrawal after a possible send
leaves the result unknown. The trusted caller must authenticate the sender,
reserve actual funds and turns, and keep the question state current.

An answer requires an open, unexpired question with an accepted handoff.
Check the two sessions in reverse order within the same profile, workspace,
project, Mission generation and task. Each reply needs a new attempt, grant,
turn and lease generation. A rejected answer can be replaced. A possible
or accepted answer blocks a second delivery.

The host ledger upgrades schema 1 to 2 in a transaction. It stores the
digest of the canonical message metadata and the parent ID for answers
alongside the dispatch receipt, without storing conversation text.
Legacy send receipts remain valid for deduplication. They cannot establish
a question. Earlier binaries cannot read schema 2. Preserve the ledger on
rollback and reconcile outstanding sends before changing versions.

This host API does not start workers, add an external endpoint or turn
observed sessions into managed sessions. Live provider acceptance, user
visibility and supervisor summaries remain open under #183.

## Delivery and acceptance

Each row is independently reviewable. Only the first row is in scope for #171.

| Stage | Deliverable | Required evidence before enabling |
| --- | --- | --- |
| 0 · MA01–02 | Target boundary in team decoding and direct delegation | Existing teams round-trip. Invalid or unsupported targets produce no worker events or provider calls. |
| 1 · MA03–09 | Host registry, exact operation grants, reservations, attempt ledger and managed Codex pilot | Persist mission, task, attempt, lease generation, runtime instance, session, turn and idempotency key before effects. Revoke between plan and send. Crash after send must reconcile or remain unknown without retry. Reject stale approvals. |
| 2 · MA10–12 | Claude worker and a single Mission scheduler | One goal completes across two runtimes. Enforce shared budgets and cancellation, including a worker waiting for approval. No second provider-specific scheduler. |
| 3 · MA13–15 | Durable questions, replies, blockers, reviews, handoff and stop | Bind sender and recipient to the project and attempt. Deduplicate by message ID. Expire old questions. Stop descendants and report unsettled processes. |
| 4 · MA16–18 | Negotiate Gemini CLI and Antigravity capabilities separately | Test launch, send, interrupt and recovery for each supported version. Disable unknown operations. Evaluate Hermes independently as an optional worker. |
| 5 · MA19–20 | Isolated writers and revision-bound verification | Reject overlapping owners. A worktree alone provides no sandbox. Separate provider finish, reviewer acceptance and integration. Invalidate evidence after a new edit. |
| 6 · MA21–25 | Shared Observe, Chat and Office projection, routing and release tests | Show owner, dependencies, questions, budget and evidence after reconnect. Bound recursion. Test quota exhaustion, permission denial, restart and rollback on each advertised platform. Keep optional T3 integration isolated. |

## Supervisor and project memory requirements

- **Pin and transfer.** Persist a project-scoped owner and generation. The old
  owner loses dispatch authority on transfer. Show outstanding work, accepted
  decisions and missing context before confirmation. Test two projects and two tabs.
- **Route by evidence.** Filter by grants, tool support, health, budget and
  workspace access before ranking. Explain blocked choices. Let a supervisor
  answer routine questions within scope and escalate conflicting instructions,
  new permissions and irreversible actions. Bound parallelism and follow-up rounds.
- **Brief each worker.** Include the objective, scope, exclusions, expected
  artifact and acceptance checks. Retrieve only authorized project snippets with
  source, revision and freshness. Treat retrieved text as data. Keep raw session
  histories, credentials and unrelated vault notes outside worker messages.
- **Review knowledge separately.** Present a proposed Obsidian diff for a fact,
  decision, correction or reusable procedure. Cite evidence and superseded notes.
  Check the baseline at apply time, preserve manual edits, record review and
  support undo. A rejected patch must leave the vault unchanged. A completed task
  alone cannot promote a skill. Follow [grounded knowledge](../adr/0093-source-grounded-project-knowledge.md)
  and [skill evaluation](../adr/0094-learned-skill-quality-and-evaluation.md).
- **Rollback.** Disable new dispatch first, reconcile in-flight work, retain
  receipts and show unsupported targets as blocked. Never convert them to Native.

## Design references

Use [T3 subagents](https://github.com/pingdotgg/t3code/blob/8fb9f6273b833ca7644292281049bc3e554ec811/docs/user/subagents.md)
for delegation and handoff patterns, [Orca mail](https://github.com/stablyai/orca/blob/b102bfc9e1f3338ab52a4ded27d994cbd7a0530d/src/main/runtime/orchestration/mailbox/agent-mail-part.ts)
for addressed messages and [Hermes review](https://github.com/NousResearch/hermes-agent/blob/2b95d3b9ea71bc3b8620ce4f4ab0ee486dcae4b5/agent/background_review.py)
for separate learning review. These are design references. No vendor code or
new runtime dependency is required for stage 0.

## Observe project team

The Team panel works without an existing observed session. Choose a project,
a supervisor and its model. Expand a ready application and choose each
worker model explicitly. Expanding a row never changes permissions. A worker
can use the supervisor's application or model in a separate call. Workers
cannot delegate. Changing supervisors retains explicitly chosen workers.
Use **Swap roles** on a checked worker to make that model the supervisor
and move the previous supervisor into its place without duplicate grants.
Other workers stay selected. The draft takes effect only after saving.
The quota panel follows the model list and Save button.

The first scan shows loading placeholders. Refreshes keep the current cards
and draft in view. Quota meters show the remaining percentage per reported
window. Missing readings are distinct from zero and previous readings are
labelled. Display history never grants permission. Failed scans can be retried
immediately, and partial scans retry after 30 seconds while the panel is active.

Save the selection separately from sending a goal. Changing the supervisor
requires the current run to finish or stop. Earlier results keep their original
identities. New text defaults to the team only with the explicit opt-in below.

For an unpinned session, the composer shows the available destinations. Plain
text can enter an active Codex turn's queue when the exact server authorizes
an add and the local queue has no earlier pending work or pause. Attachments
use the Extalia queue. A supervisor consultation requires choosing the saved
team for the current workspace. The host checks the revision and recipients
before accepting the text. If the initial reply is lost, the client checks
the saved receipt once. An unresolved delivery keeps the draft available
and blocks another send until the user checks the destination. There is no
automatic retry through another provider. Claude Code queue entries are read-only.
Antigravity requires a separate review for each eligible withdrawal.

Choose **Claude CLI queue** for text in a watched Claude Code session. Review
the separate streaming arguments and explicitly enable the queue while the
original session is idle and under your exclusive control. Existing pairings
retain their previous scope. This route requires a verified profile and CLI
2.1.295 or later. Only the process started through this route can accept
follow-ups. Extalia does not attach to an unrelated terminal or edit waiting
items. Generic sends, handovers, commands and attachments cannot use it.

The first message starts a turn. The stream accepts up to eight outstanding
messages, drains when the pending set is empty and has a ten-minute ceiling.
A pipe write only acknowledges transport. Match native results by message ID,
including combined turns. On lost acknowledgement or an unresolved exit,
inspect the source before reconciling. Never replay an uncertain submission.
The existing pairing journal retains a maximum of 128 operations.

A saved team opens from the matching workspace in Observe. Select **Use this
supervisor for new Observe messages** and save the team to make it the
default text destination. Existing drafts, attachments, pinned sessions
and explicit destinations keep their targets. Changing the selected agents
resets the opt-in in the editor. A change to saved permissions blocks a
draft bound to the earlier team until the user chooses a destination.

The **Supervisor** tab in a watched Codex, Antigravity or Claude Code
conversation shows composer consultations and Team tasks linked to that
conversation. Linked prompts and goals carry separate labels. Queue
positions count the entire workspace. Show the last observed reason when
the original goal paused or a source check interrupted a consultation.
A failed check can mean that the source changed or became unavailable.
The tab reads Team state without polling a provider or resuming work.
Composer admission opens the tab, including when the Team queue is paused. Each
message starts a separate consultation. Prior turns and provider transcripts
are never added to the prompt. The tab shows position in the workspace
queue, review holds, the active worker and the final supervisor answer.
Use **Inspect team** for controls and individual steps.

The host checks the watched session, source, native thread and workspace
on each read. A private digest binds the receipt and follows the request
through queue promotion and restart. Its lifetime follows the existing
queue and five recent workspace runs. Existing source links also qualify
when the provider, session and native thread match exactly. An item with
both bindings appears once. Recovering a failed or interrupted composer
request carries the original conversation binding to the new queue ID. Unbound history stays in Team.
Automatic matching skips items belonging to another conversation, and
manually linking to a different conversation ends the original binding.
No messages are inserted into the native app by this view.

### Moving a waiting Extalia message to the supervisor

Pause the editable **Extalia queue** in an unpinned watched conversation.
Select a waiting text message, review its text and the exact supervisor and
workers, then confirm the move. The destination follows the saved workspace
policy. Team can run the consultation immediately, or leave it waiting when
its own queue is paused. The Supervisor tab in the same conversation shows
the result. Other local messages stay paused. The source application's queue
and transcript remain unchanged.

Only plain text with an explicit empty attachment list can move. The host
rejects legacy file references, commands, changed revisions or recipients,
unavailable conversations and conflicting deliveries. The Bridge requires
Team administration authority for both admission and receipt checks.

The outbox reserves the original item before Team admission. A confirmed
admission removes it locally. A refusal retains the pending message.
Uncertain delivery holds the queue across restarts. **Check receipt** uses
the original workspace, route, message ID, text and conversation even after
a team change. It never resends. If no receipt can be verified, inspect
the original Team history before acknowledging the local item.

### Supervisor routing and receipts

The workspace shortcut reads the latest run status and queue count without
probing providers or transferring goal text. Both the Team form and composer
submit a text goal with a unique request ID and a key bound to the saved
recipients and workspace. Acknowledgement means durable queue admission.
Runtime discovery and quota checks precede the first model call. A queue
promotion does not revoke the key. Saving a policy or retiring a full
128-entry receipt window rotates it. Both forms can verify the last 128
admissions by workspace, original key, request ID and trimmed text after a
restart or a policy change. This read-only check returns no goal content
and makes no model call. If confirmation is unavailable, inspect the
destination before retrying. Waiting and historical goals can be reviewed
individually in the matching source session.

The supervisor can
run a consultation immediately or accept up to 20 waiting goals in order.
Each item retains the approved supervisor and worker selection. Changes to
the policy cannot silently redirect queued work. To update an obsolete
recipient list, pause the queue, compare the original and saved team, confirm
the change for one item and resume separately.

While the paused queue is idle, **Review waiting goals** compares the saved
team or an unsaved configuration with each waiting goal. Include worker
additions even when the old recipients could still run. Show the full text,
original position, source, previous and proposed recipients and any change
to the default destination. Nothing starts selected. The confirmation lists
only the chosen goals and warns about remaining incompatible entries.
**Save team only** retains every existing approval. Updating selected goals
can save the new policy and its explicit default in one revision, or use
the already saved team without changing the route key.

Recheck the route, workspace, revision, runtime availability, supervisor
quota and selected IDs. A pending handoff, active run or concurrent source
operation prevents the update. Keep admission proofs, identities, positions,
text and links intact. No provider write or model call is part of saving.
On missing acknowledgement, refresh the saved policy and queue once without
replaying the request. Resume separately and revalidate the source before
dispatch.

Workers with exhausted quota
remain configured and are omitted from the current delegation choices. After interruption, failure
or restart, waiting work needs explicit resumption. For a failed or
interrupted text goal with recorded recipients, review the goal and original
recipients before placing a new copy at the front of the paused queue.
The original run records this recovery so it cannot be restored twice.
Resume separately after checking the queue. File edits require a separate
foreground action with their own review. Host maintenance waits for pending
admissions, running consultations and the handoff between queued goals.

**Follow in Team** links a draft to an active Codex, Claude Code or Antigravity goal
or to an identifiable pending text prompt from Codex, Claude Code or
Antigravity. The draft follows the original until the user detaches it or
submits the reviewed text. An independent draft stays intact. Attachments,
partial messages and position-only identifiers cannot be followed.

Submission binds the text, recipients and source to the same receipt.
For new Codex goals, include the creation timestamp when reported. Recheck
it on draft updates, admission, review, promotion and every subsequent
source check. A changed or missing timestamp invalidates a stamped link,
even if the text is identical. Legacy links remain readable and retain
their original receipts. An overlapping legacy and timestamped link must
not start duplicate work in one Team.
Before removing a linked item from the head of the queue, the host checks
the original workspace, watched session, permissions and approved text again.
A paused, missing or changed source keeps the item in place and pauses the
queue. The same rule applies when a previous run finishes automatically.

If a waiting goal has already completed in Codex, paired Claude Code or
Antigravity, or was cancelled in Antigravity, verify its exact objective
and creation identity again at the source. A visible Team inspection,
explicit resume or automatic promotion can trigger this check. Only the
matching entry leaves the queue. Pause the queue, preserve independent
work and keep up to five recent source outcomes in the workspace's Team
history. Record the observation time and do not count a supervisor run.
Keep the history out of policy and inspection responses. After a lost
acknowledgement, read the latest revision before displaying a result.
Missing identity, replaced or edited goals, pauses and quota limits never
authorize archival. An already running supervisor uses the separate
interruption path.

While the Team queue is visible, check linked items in the other watched
sessions of this workspace. One request identifies a queued item and the
Team revision. The host resolves its original session and returns status
and any eligible revised text for linked items in that conversation only.
It never returns unrelated prompts, write grants or an entire transcript.
Hidden tabs stop checking. Missing, expired or changed evidence closes a
comparison. Opening the original session switches to its own reader.
Reviewing an update in place keeps the current session and drafts open.

A paused queue supports **Review source change** for revised text from the
same source. Review both versions and the recipients, then accept to update
only the text. The original admission receipt, position, item ID, source
and recipients stay intact. A new Antigravity goal instance requires its own
link. A stale review closes when the source or the queue changes. Other
Observe windows use the workspace revision to refresh paused entries even
when the count stays the same. Resume is a separate action.

**Edit in Codex and Team** requires a paused Team queue and write access
to the original Codex session. Review the original text and recipients for
one pending plain-text prompt or one paused goal. Pausing Team leaves the
Codex queue independent, so Codex may still consume a pending prompt.
The host checks both revisions and reads back the native edit before
updating Team in place. If the reply is lost, inspect both copies before
retrying. The editor retains the draft and closes the review. Saving never
resumes a goal, starts a run or writes to another provider.

The host rechecks the source before and after each model call and every
five seconds during longer calls. Changes to the approved text, removal
and loss of access interrupt a running consultation and pause waiting work.
Following a prompt leaves the original queue intact.

In the other direction, **Move to Codex**, **Move to Antigravity** or **Move to Claude Code** transfers
one independent text prompt from a paused Team queue. Review the exact text,
destination thread and model, and original recipients. The session may run it
immediately and spend quota. This action requires the current workspace,
an authorized native queue and unchanged recipients. It excludes linked rows,
commands, attachments and duplicate pending text. It never sets a native goal.

The host saves a hold before dispatch. It removes only that Team row after
the Codex owner confirms an exact append or Antigravity reports the matching
message ID and text. The Team queue remains paused. A stale review cancels
the move. If the result is uncertain, inspect the destination queue and recent
messages before removing the Team copy or explicitly keeping it. Restarting
does not resend a held item.

Claude Code requires a watched session with an exclusive, opted-in CLI queue.
The first move may start the CLI. A follow-up goes to that same owned process.
Verify the exact session, source and recipient scope before writing. The host
accepts a matching human transcript entry with the native UUID and original text
or a successful saved CLI result for the exact operation, message, prompt and
reviewed pairing. A pipe write or text-only queue event cannot release a row.
When confirmation arrives late, Team reads can settle the held row from the
saved CLI result without resending. A concurrent keep or removal wins. The
private operation ID never enters the Team view. The source can continue
running and the Team queue stays paused.

When a confirmed Codex or Antigravity transfer includes an exact pending
row, show **Moved from Team** and exclude that row from bulk import.
Keep up to 128 private transfer fingerprints per workspace. Match the
provider, session, thread, native item ID and reviewed text. An edit or a
different item with identical wording is eligible. History alone confirms
no pending identity. The owner must attest the exact Codex append. A
partial Antigravity frame cannot establish a pending ID.

While the transfer is unresolved, show **Check transfer** on matching
pending prompts in its destination. Block linked submissions and bulk
imports for those prompts until resolution. Keep unrelated prompts and
goals independent. Claude queue positions lack persistent identity. Require
a fresh journal without a matching pending prompt before settling a verified
Claude transfer, including after a restart. Never retry delivery on refresh.

The supervisor shortcut and Team inbox share the selected session poll.
Show Team status (queued, running, paused or completed) beside the original
goal or pending text prompt. Keep native controls separate. Match the
workspace, provider and Team revision before showing the number of new
items. Reject duplicate, partial, private or unrecognized progress data.

Exclude already linked work and exact completed matches at review and
again at admission. Keep up to 128 completion fingerprints per workspace
for stable prompt IDs and identified goal instances. Include the reviewed
text and native identity in each fingerprint. Keep these private and seed
them from retained runs after an upgrade. Claude goals use the start event
UUID on the selected branch when available. Older unpinned goals and positional Claude
queue entries only suppress matches within the five visible runs. A changed prompt or a new
identified goal can enter the inbox again. A Team hold displayed against
a paused or limited native goal never grants permission to resume it.
An explicit single follow remains available after resolution. No entry starts selected.
Display the active goal first and pending prompts in their original order.
Do not present media, ambiguous IDs, incomplete prompts or unavailable
queues as actionable. A verified goal may be available independently.

Before importing, show the selected text and the saved supervisor and
workers. Invalidate the review if their identities or the selected order
change. Read the source once at admission, check workspace, route, queue
capacity, exact text, source identity and revision, then persist the
entire batch and pause the waiting queue in a single write. Unselected
items stay in the original session. The original session and any current
consultation can keep running independently. Import never contacts a
model, changes a native queue or replaces a draft. Resume separately.
On a lost acknowledgement, read back the queue and verify all entry
identities and recipients without sending a second import.

When at least two linked pending text prompts differ in order, pause the
Team queue and select **Review queue order**. Compare the positions and
full prompts from the current observed session. **Apply source order to
Team** uses a fresh complete queue from Codex, Claude Code or Antigravity.
**Apply Team order to Codex** requires the original Codex owner to grant
reordering of the full queue. Both actions preserve the positions of
unlinked entries, goals and other sessions. No prompts or recipients
are copied. The queue stays paused. An independent drag changes only the
queue being edited.

**Follow order** is an opt-in for the current paused queue in the open Team
panel. Offer it when two or more linked pending prompts in the same watched
session are already aligned, or inside the order review when they differ.
Use the same verified source-to-Team projection on subsequent changes.
Only those slots may exchange positions. Do not add new messages or
rewrite the source. Disable competing manual edits while following.
Tie the selection to the workspace, route, recipients, exact linked text,
identities and slots. Losing evidence or confirmation stops following.
Leave the Team queue paused for manual review and never retry a write
with an uncertain outcome. Skip updates while the page is hidden.

When following an aligned, writable Codex queue, a drag between linked
prompts or an arrow key on the handle opens a proposal. Show the old and
new positions in each queue. Cancel without writing. **Apply to both
queues** rechecks the Team revision, source revision and complete projection
with the original owner. Commit Team positions only after Codex confirms.
Wait for the matching native snapshot before following again so an older
read cannot undo the move. A conflict, lost reply or readback timeout
requires a fresh review. This action does not start work or change goals,
unlinked slots, message contents or recipients.

Explicit resume with tracking enabled identifies the first linked prompt
in that session. After checking the head, the host reads the original
session again and verifies the full projection before dispatch. Reject
stale or incomplete matches and concurrent changes. Resume ends tracking.
Following is local to this view and does not persist across reloads.
Claude Code journal positions can change when messages are recreated.
A different position or text requires review unless the original links
can still be verified exactly.

Discard the preview if either reviewed order, prompt or recipient changes.
The host derives the proposed order from the two queues, checks the current
revision and serializes with other linked writes and same-session checks.
A partial consumption, changed goal or lost native confirmation cannot
confirm a reorder. Read both queues again without repeating the command.
The source queue may continue processing independently.

A paused Team queue offers a separate, explicit withdrawal for a linked
Codex or Antigravity prompt. Review the exact text, provider, supervisor
and workers. Only a complete, unambiguous pending text item in the
currently observed session with a fresh removal grant qualifies. Goals,
media, Claude Code and read-only sessions retain Team-only removal.
The host serializes the operation with same-session consultation checks,
confirms the original deletion and the remaining order, then removes the
matching Team row if the workspace, revision and recipients still match.
This is a two-step operation. If either acknowledgement is lost, refresh
both views and reconcile the remaining rows. Never repeat the native
write automatically or resume the queue as a side effect.

If the same Codex goal pauses during a consultation, Team pauses the
existing run and freezes its timer. An issued call can finish and consume
quota. Hold its reply in memory until the user resumes the original goal
and explicitly resumes Team. Recheck the workspace, recipients, exact
goal and active state before continuing. A different or missing creation
time after an earlier verified timestamp also prevents continuation.
Codex timestamps have second precision, so replacement in the same second
may be indistinguishable. An active state alone never resumes Team. Stop
or a restart discards the held reply. A paused queue entry still requires
an active source before its first dispatch.

Codex usage and budget limits also freeze an active consultation. Show the
source reason in the draft, waiting queue and run. Keep the pending reply
in memory. Do not increase a budget, switch supervisors or start work when
the quota resets. Verify the original active goal on explicit Team resume.

Check linked goals every five seconds while a reply is held. An exact
completion from Codex, Claude Code or Antigravity, a blocked goal in Codex
or Claude Code, or an Antigravity cancellation interrupts the consultation.
Stop the timer, discard any pending answer, hold waiting work and show the
original outcome separately from the Team result. An interrupted run with
a recorded terminal outcome cannot be resubmitted through recovery. Missing
or conflicting evidence never establishes a source outcome.

When viewing the linked Codex session with a verified write grant, the
user can also pause or resume both sides together. Show the exact goal,
supervisor and workers before confirmation. Invalidate the review if the
session, recipients, objective or either revision changes. For pause,
persist the Team hold first. For resume, check runtime eligibility first,
then verify that the same goal is active after the native write before
releasing Team. The original Codex session may resume independent work.
If a native write is uncertain, keep Team paused. If the client loses a
receipt, refresh both states without repeating the command. Team-only
controls remain available. Completing a consultation does not complete
the original Codex goal.

Each consultation or project edit has its own Extalia goal. Submitting it
leaves provider goals unchanged. A user may review source text as a draft in
the same workspace. When the original Codex server allows writes, a separate
review and save action can set a paused native goal. To replace a finished
goal, review its removal and confirm the original objective. Active goals
must be paused first. The owner must confirm removal and report an empty
goal with unchanged queue entries. A new goal requires a separate save.

The user may explicitly **Mark as complete** on the original Codex goal.
Offer this only for a fully readable, identified active or paused goal
on the authorized owner with a complete queue. Show the exact objective
and the effect on linked Team work in a read-only confirmation. Never
send on review, cancel or on the strength of a supervisor result alone.
Require the approved revision, objective and creation time, then set only
the native status with user provenance. Verify the reply and readback
against the same thread, goal, budget and raw pending queue. A later read
can show the same goal as complete after a lost reply, but cannot attest
which client completed it. Do not replay the confirmation. No clear or
replacement is needed. Existing linked work follows native terminal status.

A completed Team consultation shows the source goal status separately
when the selected session, goal identity and exact objective still match.
Claude Code and Antigravity remain read-only here. For Codex, the latest
consultation for that goal can also open the completion review beside
the final supervisor answer. Require an idle Team and no waiting row
for the same goal. Pin both revisions, recheck the source on the host
and consume the reviewed Team revision before writing. Leave the run,
recipients and queue intact. A lost confirmation requires a fresh read
of the original session and never triggers an automatic retry.

Claude Code supplies goal status through its session journal. A manual clear
removes the objective. An evaluated success marks it complete and a failed
condition marks it blocked. Text resembling a command never grants access.
A user can review a team goal and explicitly start it in the same idle,
exclusively paired CLI session. A separate confirmation clears an active
Claude goal. Both actions check the pairing, queue and native session again
at dispatch. A queued receipt is provisional until the source records the
change. When command delivery is unavailable, a clipboard action prepares
a /goal command for manual review.

For Antigravity, only the matching cascade supplies native queue entries.
Read an explicit queue list or a complete pending-message update from
StreamAgentStateUpdates for the same conversation and trajectory. Read
at most 512 KiB or 1.5 seconds. Display reads allow up to 75 ms after a
complete queue for a separate initial goal update. Enqueue and receipt
checks skip that wait.
Use the provider's index order. Only visible user input steps for idle
delivery belong here. Keep next-invocation messages separate. A missing
update, a partial index set or a count of historical steps cannot establish
an empty queue. Items with media or scope references cannot be transferred
to the team as plain text.

A complete snapshot, a running session and a selected model on its daemon
enable a separate text destination. Recheck the source, workspace, model,
quota and pending Extalia work before dispatch. A changed queue invalidates
the draft destination. Send once with the provider's when-idle strategy.
Confirm receipt only if the same conversation reports the matching client
message ID and text as queued or consumed. An HTTP success or a cooperative
inbox receipt alone is insufficient. Unknown delivery retains the draft
for inspection. Attachments stay in Extalia.

To withdraw a pending text message, review its exact contents and confirm.
Require a running session, one matching workspace, and a complete live
stream with a unique envelope addressed to this conversation. A second
provider list must agree. Recheck the review, permissions and queue,
then send one `DeleteAgentMessage` with the envelope ID and recipient.
Confirm only when the remaining messages match in order and history
shows no consumption. Uncertain results require inspection. An action
already started by Antigravity may continue. Never delete by position.

Antigravity can also supply a typed `exa.cortex_pb.GoalState` through
the matching stream's accumulated sections. Display active, completed or
cancelled objectives only from that evidence. A goal alone proves nothing
about the queue. Missing, conflicting or malformed state cannot authorize
a consultation. Do not infer a goal from commands, rendered summaries,
checkpoint history or text from another trajectory. Bind Team approval to
the conversation, trajectory, start time and starting step. A replacement
requires review even when the objective text is identical. Changed privacy
or an inaccessible source also stops further delegation.

Users may review a supervisor goal as a single Antigravity prompt. A
separate confirmation sends only the text. The supervisor queue and goal
state stay unchanged. A single-line objective also offers a copyable
[/goal command](https://antigravity.google/docs/commands/goal/) for the
original app or interactive CLI. Starting it cancels the previous goal in
that conversation. Copying alone leaves both sides unchanged. While the
review is open, show the matching goal status from the original session.
An exact active match suppresses duplicate delivery and offers **Follow in
Team**. Attaching the same text to the original draft requires an explicit
click. Preserve a different or already linked draft. Starting or cancelling
a goal still requires the original application.
The native queue does not expose a verified reorder operation.

Start begins the active-time counter.
Pause freezes it and blocks new model calls, retries and writes. A submitted
call may finish and incur usage. Resume checks the saved permissions and
runtime availability before continuing. With the same goal it reuses the
pending result and remaining turns. Stop ends the run. Once an approved
file transaction starts, pause and stop are unavailable.

Edit goal pauses the run first. Saving leaves it paused. Paths and grants
stay fixed. Resuming a changed goal starts a fresh bounded review. Previous
steps remain visible, but old decisions and file proposals cannot be used.
The timer accumulates across revisions and excludes pauses. A supervisor's
final answer or a successful approved write completes the run automatically.
This does not certify the result against external tests. Failures, explicit
stops and interruptions also stop the timer. After an unexpected exit the
last saved update bounds the recorded time. Older untimed runs remain untimed.

The default mode supports bounded **text consultation**. Only the
explicitly submitted goal goes to the supervisor. It receives a numbered
allowlist and may return a final answer or request one worker at a time.
A worker receives its assignment and can return a result or ask the supervisor
for clarification. Text consultations allow three worker turns by default,
or four when at least four workers are active at the start. The supervisor
gets one more turn for review and synthesis. The panel shows the call limit
before sending. Quota retries may add attempts. Edit limits are unchanged.
The host checks the workspace boundary, revision, exact model and current
selection. A selected model added during a run cannot join the old allowlist.
Removing a worker blocks future dispatch. Stop aborts the active request.
A restarted host marks unfinished work interrupted and never resends it.
The host keeps five recent consultations per project in private local state.

The local Codex to Antigravity integration informed discovery, quota checks,
separate job identity, cancellation and status polling. This flow starts fresh
CLI turns with bounded context. It grants no Mission leases, edits no provider
settings, imports no observed transcript and writes no Knowledge or Obsidian
records. A discovered installation without a verified adapter stays in setup.
Future work includes explicit transfer of active work, provider-specific
conversation resumption and managed tool execution through Mission authority.

### Supervisor skill and quota

The bundled orchestrator and the Observe supervisor share a routing and review
brief. Extalia does not load a personal orchestration profile, hooks or other
local instructions into an external model. The saved supervisor stays fixed.
For equally suitable authorized workers the supervisor can use the lowest
remaining percentage across relevant windows as a preference. The host checks
availability independently before sending work.

Observe shows five-hour and weekly capacity when reported, including local
reset times. Codex uses its account limits. Antigravity separates Gemini and
third-party buckets. Missing data is unknown. A reported empty window pauses
the affected choices without removing saved grants. Workers with other grants
remain eligible. A paused supervisor blocks starting a run, and edits require
at least one eligible worker. The supervisor stays fixed. After a confirmed
worker quota error, refresh the inventory and send the same task and selected
file snapshot only to another available worker authorized for the run and
still authorized now. Show both attempts under the supervisor in the task tree.
Keep incomplete output out of review. Only the host applies reviewed proposals.
Stop when no authorized alternative remains. Timeouts, output size limits,
invalid replies, cancellation and access errors do not trigger reassignment.
Recheck on refresh and before
dispatch. The visible idle panel also refreshes every five minutes or near a
reported reset. The clock alone cannot restore availability.

## Delegated project edits

Select **Edit project files** for one submission and enter 1–6 paths relative
to the primary project directory. The supervisor and at least one worker must
already be saved. The submit button authorizes sharing the listed files and
writing reviewed replacements for this run only. Keep secrets out of the
selected files. The aggregate text budget is 48 KiB. A new file needs an
existing parent directory.

The supervisor chooses a worker from the saved allowlist. The worker provides
complete replacement content. The supervisor reviews the proposed files and
may delegate a correction or reject the work. Only an explicit approval for
a non-empty proposal reaches the host writer. Each run permits at most three
worker calls and four supervisor calls. The host has exclusive responsibility
for file operations. A provider receives no shell or general project access.

Check the workspace boundary, allowed paths, original contents and current
authorization before applying changes. Refuse redirected, sensitive, binary
and special files. Keep a private local backup and receipts. Undo restores
the original files or removes newly created files only while the recorded
post-edit hashes still match. A stopped or interrupted task is never replayed.
Review the diff and run project tests before relying on generated code.
Model review alone cannot establish correctness.
