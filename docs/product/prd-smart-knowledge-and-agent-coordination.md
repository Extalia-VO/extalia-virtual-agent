# Smart Knowledge and addressed Mission replies

Proposed on 2026-12-28. Tracks [#182](https://github.com/Extalia-VO/extalia-virtual-agent/issues/182)
and [#183](https://github.com/Extalia-VO/extalia-virtual-agent/issues/183) under #172.
This design adds no permissions, timers or model calls. Economy is a proposed
opt-in experiment. Keep existing installations on their current settings.

## One user request, one accountable supervisor

In Observe the user pins a supervisor, for example an authorized Codex session.
A Mission records that exact session and its scope. The supervisor can ask a
Claude Code worker to implement a change and a Gemini worker to verify it.
Opening Office, reading another transcript or changing a pin cannot redirect
in-flight work. An agent without a proven send capability stays read-only.
Show an explicit handoff for unsupported Antigravity, Hermes, OpenClaw or other
sessions. Never substitute Native or infer access from a display name.

[My Virtual Office group sessions](https://github.com/eliautobot/my-virtual-office/blob/9501b64a86c387557eba04396fb32cf56b6c7508/app/office_org/groups.py)
separate group history and targeted turns. Its
[delivery layer](https://github.com/eliautobot/my-virtual-office/blob/9501b64a86c387557eba04396fb32cf56b6c7508/app/office_org/delivery.py)
assembles context for eligible recipients. Adopt the distinction between
seeing a message and starting work. In Extalia, an unaddressed post wakes
zero workers by default. Display names and mentions are suggestions for the
recipient picker. Text from tools, chat or a vault cannot authorize a send.

1. Bind each assignment, question, answer, evidence submission and review to
   profile, workspace, project, Mission generation, task, sender, recipient,
   message ID and optional parent ID. Record a deadline and approved context
   references. Allow one active supervisor per generation.
2. Validate membership, runtime identity, current action grant, source access,
   writer lease and remaining turn, time and cost limits at dispatch. A
   budget with unknown headroom blocks automatic paid work. Recheck after
   queueing. A worker can ask a peer only on an approved route. Otherwise
   send the question to the supervisor for resolution.
3. Persist the intent before delivery. Deduplicate by message and recipient.
   Distinguish queued, delivered, answered, expired, cancelled and unknown.
   An uncertain receipt requires reconciliation. A late answer is history
   only. Pause loops on repeated unresolved questions or exhausted limits,
   preserving the pending question for the user. Never grant a fresh budget
   on restart or supervisor replacement.
4. Let the reviewer inspect the exact artifact revision and test evidence.
   Reject stale results. The supervisor returns one summary with evidence,
   unresolved questions and failed deliveries. Office shows the same state
   and opens the relevant thread. It cannot dispatch on scene selection.

## What happens between prompts

On the main branch at 7934200, [the learning schedule](../../packages/host/src/learningSchedule.ts)
uses a default 60-second delay, supports a 600-second snooze and allows a
10-second delay for knowledge updates. A queued item does not prove a paid
call. Measure model starts separately. Preserve the safety rules in
[ADR 0092](../adr/0092-durable-learning-admission.md),
[ADR 0093](../adr/0093-source-grounded-project-knowledge.md) and
[ADR 0094](../adr/0094-learned-skill-quality-and-evaluation.md).

| Event | Immediate local action | Durable Knowledge action |
| --- | --- | --- |
| User changes a project preference | Supersede the old instruction in authorized working context | Stage the decision with scope and provenance |
| Workers repeat one unsupported claim | Group by original source and revision | No promotion through repetition |
| Tests pass on the accepted revision | Record the evidence link and affected topic | Consider the verified change for the next batch |
| Two sources disagree | Flag uncertainty and suppress stale guidance | Ask for resolution before changing the disputed note |
| A Markdown file changes or disappears | Refresh local metadata and invalidate stale references | Revalidate affected sources only |
| A summary quotes an earlier generated note | Trace its original evidence | Reject cycles and self-generated evidence |

Capture only allowed, sanitized references. Retain the existing expiry and
deletion rules. Revoke access in queued work and working context immediately.
Vault synchronization, prompt capture and working-context updates consume no
new consolidation calls. A correction of user intent applies within its scope
immediately. A factual claim still requires evidence.

## Economy admission and recovery

Use a local decision with an injected clock. Group by stable project identity
within the owning profile and workspace. Switching agents, opening a second
window or renaming a project must not create another allowance.

- Stop on disabled automation, missing scope, revoked access, conflicting
  work, unresolved effect, unavailable budget or unreliable clock. Show the
  reason. Other independent projects can proceed.
- Compare admitted source revisions to the committed manifest. Skip empty,
  unchanged, duplicate, generated-only or unsupported material without a model.
  Defer disputed topics. Retain independent verified topics. Select a bounded
  batch of affected notes and original references. Leave overflow pending.
- Wait until the later of 60 minutes after relevant project activity and
  24 hours after the last automatic paid start. Use elapsed UTC time across
  midnight and daylight saving changes. A timer only requests a recheck.
  Background scans and the scheduler's own writes cannot reset the quiet time.
- Under one durable project claim, recheck eligibility and reserve the approved
  budget before the first possible paid effect. Share this claim across all
  consumers. Allow one automatic paid cycle per rolling 24 hours, with one
  bounded model request in the pilot. Release a reservation only with proof
  no request started. A crash after possible dispatch blocks retries until
  reconciled. Keep the consumed allowance even if the result is rejected.
- Validate cited revisions and destination hashes again before applying the
  proposal. Preserve human edits and unrelated notes. Use the existing review
  and backup path. Advance coverage only for accepted sources after a verified
  write. A rejected or stale proposal cannot mark evidence as learned.

Show pending topics, reason for waiting, earliest eligible time, last paid
start, cost when known and source links in English and Indonesian. Separate
Run now from scheduled work. Require explicit cost confirmation and existing
grants for manual paid work. Serialize it with automatic work, refresh
coverage afterwards and preserve the automatic limit. Keep snooze and pause.
Never raise frequency or budget automatically.

## Acceptance and rollout

| Synthetic scenario | Required observation |
| --- | --- |
| Activity ends 09:00 UTC, previous paid start yesterday 11:00 UTC | Wait through 10:59, recheck at 11:00 |
| Another relevant edit at 10:45 | Earliest start moves to 11:45 |
| 100 prompts repeat covered evidence | Zero consolidation requests and zero note writes |
| Two hosts wake together and one crashes after sending | One possible charge, no automatic replay |
| An unrelated project remains busy | Eligible project proceeds with its own claim |
| User corrects a preference during cooldown | Next authorized worker sees the correction, vault unchanged |
| A recipient is revoked after queueing or a question is replayed | Zero extra sends, visible reason |
| Three observers read an assignment to one worker | One worker starts, one final supervisor answer |
| Source changes while review is open | Stale write blocked, new revision pending |

First replay synthetic timelines without provider access and compare eligible
batches, skipped calls and time to usable corrections with current scheduling.
Then test durable claims, restart, revocation and recovery against temporary
profiles. Ship addressed replies behind capability checks independently.
Enable the Economy pilot only after both budget enforcement and review
controls pass. Evaluate wrong or stale guidance, accepted evidence and
repeated mistakes alongside cost. Rollback disables new admissions and drains
or reconciles existing claims without deleting pending evidence.
