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
identities. The ordinary Observe composer keeps its existing destination.

A saved team opens from the matching workspace in Observe. Its supervisor can
run a consultation immediately or accept up to 20 waiting goals in order.
Each item retains the approved supervisor and worker selection. Changes to
the policy cannot silently redirect queued work. After interruption, failure
or restart, waiting work needs explicit resumption. File edits require a
separate foreground action with their own review.

Each consultation or project edit has its own Extalia goal. Submitting it
leaves provider goals unchanged. A user may review source text as a draft in
the same workspace. When the original Codex server allows writes, a separate
review and save action can set a paused native goal. Otherwise an explicit
clipboard action prepares a /goal command for manual review. Start begins the active-time counter.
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
