# Architecture decision records

Important, hard-to-reverse choices are recorded here (PRD §42). Copy the format
of an existing record, number it sequentially and link it from this table.
ADR 0017 is unused; the index lists every existing numbered record.

## Reading decisions and implementation status

A decision marked **accepted** is not proof that its complete implementation or
release acceptance passed. Rows retain their recorded slice/version scope.
Use the [module hubs](../modules/README.md) and
[PRD status](../product/README.md) for current done/remaining work.

Later decisions amend earlier records without deleting their historical evidence:

- ADR 0068 supplies the platform-scoped pinned scanner integration after the
  earlier worker/scanner prerequisites.
- ADR 0071 supersedes ADR 0069's mandatory backend-language destination while
  retaining the ownership inventory and measured resource/compatibility gates.
- ADRs 0073–0078 cover automatic skill preparation, deferred learning,
  workspace Knowledge, work continuity, marketplace and observed association.

## Decision index

| ADR | Decision | Recorded status / scope |
| --- | --- | --- |
| [0001](0001-clean-public-repository.md) | Clean public repository with selective migration | Accepted |
| [0002](0002-desktop-shell-electron.md) | Electron for the Desktop shell | Accepted (packaging decided in 0006) |
| [0003](0003-source-first-workspace-packages.md) | Workspace packages export TypeScript source | Accepted |
| [0004](0004-managed-and-observed-sessions.md) | Managed and observed sessions share one protocol | Accepted |
| [0005](0005-extalia-native-runtime.md) | Extalia Native runtime for API-only connections; memory and skills have one owner | Accepted |
| [0006](0006-updates-and-packaging.md) | Desktop auto-update with electron-builder; npm updates for the Web client | Accepted |
| [0007](0007-native-orchestration-contracts.md) | Additive native orchestration wire contracts; retain current runtime and event protocol | Accepted |
| [0008](0008-in-memory-native-mission-supervisor.md) | In-memory native mission supervisor before host integration | Accepted |
| [0009](0009-native-missions-in-session-host.md) | Native missions through the existing session host | Accepted |
| [0010](0010-lead-mission-planning.md) | Accountable lead mission planning (proposal only, read-only, deterministic fallback) | Accepted |
| [0011](0011-mission-ui.md) | Mission launch, plan review and monitoring UI (task-state progress, answers unverified) | Accepted |
| [0012](0012-mission-planning-admission-and-retained-graphs.md) | Shared planner admission and retained mission dependency graphs | Accepted |
| [0013](0013-transactional-mission-checkpoints.md) | SQLite WAL mission checkpoint transactions and one-time sidecar import | Accepted |
| [0014](0014-atomic-native-mission-events.md) | Atomic native control events and fail-closed execution acknowledgement | Accepted |
| [0015](0015-mission-budgets-and-usage.md) | Mission runtime budgets (duration, tokens, concurrency) and honest provider-reported usage | Accepted |
| [0016](0016-office-mission-projection.md) | Office projection of native mission workers (queued/running/ended/unknown, spawn-queue admission) | Accepted |
| [0018](0018-observed-approval-bridge.md) | Observed approval bridge: opt-in per adapter, long-poll decisions, never auto-allow, no decision on failure (research for Claude Code, Codex, Hermes, Antigravity/Gemini) | Proposed |
| [0019](0019-sqlite-driver-and-database-ownership.md) | SQLite driver and database ownership for the Rust core (rusqlite bundled, one writer per file, separate core database, crate-local migrations) | Accepted |
| [0020](0020-daemon-ipc-transport.md) | Daemon IPC transport and process model (sidecar over stdio now, service deferred to W8, renderer and browser never reach the daemon) | Accepted |
| [0021](0021-rust-integration-strategy.md) | Rust integration strategy (strangler behind AgentHostApi, extalia-core + extalia-daemon, pinned toolchain, schemas from @extalia/protocol, benchmark gate) | Accepted |
| [0022](0022-python-worker-distribution.md) | Python worker distribution and NDJSON stdio protocol v1 (bundled in self-contained installers, built with uv in CI, never required for chat or orchestration) | Accepted |
| [0023](0023-skill-scanner-adapter-pinning.md) | Skill scanner adapter pinning (scanner facts unverified, pinned version and hash, evidence-derived schema, fail closed when absent) | Accepted |
| [0024](0024-profiles-acl-and-vault-roots.md) | Profiles, ACL and vault roots (profile as security boundary, one profile per workspace, ACL on nodes and edges, default vault under the data directory with optional validated folder, publish-only shared vault, memory note import) | Accepted |
| [0025](0025-skill-manifest-and-immutable-revisions.md) | Skill manifest and immutable revisions (JSON sidecar manifest, tree SHA-256 revisions, one unified lifecycle, attestation binding, TOCTOU hash points, skill tables in the core database) | Accepted |
| [0026](0026-permission-enforcement-point.md) | Permission enforcement point (tool execution boundary in the core, declared permissions as ceiling not grant, deny when the daemon is unavailable, no self-approval, digest-bound expiring approvals, UI displays only) | Accepted |
| [0027](0027-evidence-and-provenance-model.md) | Evidence and provenance model (append-only evidence records, confidence basis instead of scores, observed output always untrusted, `insufficient_evidence` rules, redaction before export) | Accepted |
| [0028](0028-workspace-isolation-for-write-capable-workers.md) | Workspace isolation for write-capable workers (one Git worktree per worker under the data folder, pinned base, serial integration queue with test gate and digest-bound user approval, fast-forward/compare-and-swap only, orphans reported never auto-deleted, non-Git workspaces refused) | Proposed |
| [0029](0029-learning-loop-experiences-evidence-candidates.md) | Learning loop: experiences, evidence and candidates (L1 capture from finished native missions only, masked and bounded; kind-fixed evidence trust, observed claims always untrusted; `insufficient_evidence` below 2 verified successes; user-only digest-bound decisions; L2 via managed-note CAS writes, L3 only staged into the skill import inbox for the W3 flow) | Proposed |
| [0030](0030-authoritative-mission-recovery-inspection.md) | Read-only Rust mission recovery snapshots and explicitly owned host projection refresh, without replay or clearing genuine execution uncertainty | Accepted; inspection slice delivered v0.4.109 |
| [0031](0031-native-lease-heartbeat-and-fencing.md) | Independent native lease renewal, exact holder/lease checks and fail-closed runtime authority loss | Accepted; gate 3.3B delivered locally v0.4.118 |
| [0032](0032-periodic-native-lease-reaping.md) | Periodic profile-scoped lease reaping and canonical uncertainty quarantine independent of stdin activity | Accepted; gate 3.3C delivered locally v0.4.119 |
| [0033](0033-durable-execution-observations.md) | Immutable execution admission identities and bounded turn-promise settlement observations without clearing uncertainty | Accepted; gate 3.3D1 delivered locally v0.4.120 |
| [0034](0034-tracked-local-operation-drain.md) | Sealed tracked local operations and known owned-child exit, with separate scoped durable evidence | Accepted; gate 3.3D2 delivered locally v0.4.121 |
| [0035](0035-atomic-canonical-recovery-review.md) | One pinned canonical recovery view with profile-bound review digest and explicit missing task admissions | Accepted; gate 3.3D3 prerequisite delivered locally v0.4.122 |
| [0036](0036-prd-v2-compatible-adoption.md) | Compatible PRD v2 adoption: additive control namespace, scoped capability claims, explicit authority/revisions and retained acceptance gates | Accepted for additive contracts; runtime activation gated |
| [0037](0037-provisional-delegation-reservations.md) | Scoped provisional delegation escrow, atomic CAS/receipt persistence, conservative clock and immutable history | Accepted for storage prerequisite; no dispatch authority or runtime activation |
| [0038](0038-admission-bound-native-action-intents.md) | Native edit-intent lifecycle bound to actual execution admissions and leases, with irreversible expiry/withdrawal | Accepted for non-executable storage; positive approval and effect gates remain open |
| [0039](0039-read-only-skill-dependency-preflight.md) | Exact-pin dependency/compatibility diagnostics over a bounded read-only profile snapshot | Accepted for diagnostics only; activation and scanner gates remain open |
| [0040](0040-eligibility-first-skill-routing-preview.md) | Eligibility-first category/intent routing over exact active revisions and workspace approval applicability | Accepted for read-only core preview; runtime selection remains open |
| [0041](0041-probe-only-worker-protocol.md) | Bounded probe-only worker NDJSON contract and pure Rust exchange retirement | Accepted for protocol tests; production launcher, Python bundle and scanner remain open; historical scope, later scanner evidence in ADR 0068 |
| [0042](0042-owned-health-probe-supervision.md) | Rust ownership, bounded pipes and watchdogs for direct-child health probes | Accepted for library/test fixtures; no production scanner, sandbox or descendant settlement |
| [0043](0043-worker-bundle-artifact-observation.md) | Independent manifest pin, portable exact inventory and bounded content observation | Accepted for staging observations; no executable authority, actual bundle or Windows certification |
| [0044](0044-relocated-developer-python-bundle.md) | Pinned USTAR staging, preserved licenses and relocated native CPython health experiment | Accepted for explicit developer testing; no production Python/scanner or platform certification; historical scope, later scanner evidence in ADR 0068 |
| [0045](0045-progressive-workspace-memory.md) | Bounded workspace recall and independently maintained memory-recall/Caveman guidance | Accepted for Native Chat/Teams; no automatic capture, upstream installation or learning promotion |
| [0046](0046-original-planned-task-membership.md) | Original planned tasks captured with mission creation and checked on admission/recovery | Implemented locally v0.4.152; no complete executor/child ownership or closure authority |
| [0047](0047-durable-native-planning-lifetime.md) | Durable pre-effect automatic-planning lifetime, weak observations and host recovery guards | Verified locally v0.4.153; no executable authority, mission closure or remote/child settlement |
| [0048](0048-skill-routing-application-preview.md) | Exact-revision skill routing diagnostics through the daemon, host and Skills UI | Verified locally v0.4.154; no runtime selection, activation or permission grant |
| [0049](0049-mandatory-external-skill-ingress.md) | Mandatory scanner-gated external catalogs and reads, canonical built-ins and review-only legacy input | Verified locally v0.4.155; production scanner remains unavailable and generic documents are not automatically scanned; historical scope, later scanner evidence in ADR 0068 |
| [0050](0050-explicit-prompt-skill-candidates.md) | Explicit per-message learning creates generated library candidates with mandatory inspection | Verified locally v0.4.156; no approval/activation or production scanner claim; historical scope, later scanner evidence in ADR 0068 |
| [0051](0051-knowledge-independent-of-mission-backend.md) | Knowledge and direct vault setup independent of mission routing, using one lazy sidecar | Accepted |
| [0052](0052-durable-mission-preparation-lifetime.md) | Durable mission-start preparation before credentials/worktrees, local handoff and shutdown drain | Verified locally v0.4.183; no execution/closure authority |
| [0053](0053-evidence-based-native-process-partition.md) | Resource-based Rust/TypeScript/Python ownership and bounded file pages with measured comparison | Measured process-partition baseline; later placement decision in ADR 0071 |
| [0054](0054-native-status-and-recovery-inspection.md) | Shared Native status, actual invocation evidence, run-bound cancellation and guarded receipt recheck | Implemented locally; full gate passed v0.4.186; no replay or force-clear |
| [0055](0055-native-memory-integrity-and-context-budgets.md) | Inspectable revision-aware Native memory, cache accounting and explicit context budgets | Implemented; full gate and temporary-host UI verified v0.4.187 |
| [0056](0056-native-write-drain-and-relevant-memory.md) | Sealed Native persistence, accepted-prompt checkpoints and relevant metadata recall | Implemented; independent review and full gate verified v0.4.188 |
| [0057](0057-bounded-native-skill-discovery.md) | Turn-scoped bounded skill metadata, paged discovery and fresh registered reads | Implemented; independent review and full gate verified v0.4.188 |
| [0058](0058-native-team-connection-authority.md) | Explicit Native team connection/model grants, per-member routing and bounded concurrent workers | Accepted |
| [0059](0059-native-workspace-folder-authority.md) | Selected Native folders, two-sided cross-workspace authority, context admission and unconfined-command refusal | Implemented v0.4.200; full check passed v0.4.201 |
| [0060](0060-observed-codex-same-server-control.md) | Explicit observed Codex attachment to the original server/thread and native question handles | Accepted; native endpoint and adapter validation required, no private Desktop IPC |
| [0061](0061-observed-reply-channels.md) | Explicit same-session replies for observed apps | Accepted for cooperative tool returns and conditional Hermes gateway attachment. |
| [0062](0062-codex-queue-and-native-permissions.md) | Persistent Codex queue setup and explicit native permissions | Accepted; extends ADRs 0060 and 0061. |
| [0063](0063-codex-synchronous-permission-hooks.md) | Scoped synchronous Codex permission hooks | accepted (2026-11-08). Real Desktop activation and user manual testing pending. |
| [0064](0064-extalia-pending-prompt-queue.md) | Extalia-owned pending prompt queues | accepted (2026-11-08). |
| [0065](0065-event-driven-team-meetings-and-profile-vaults.md) | Evidence-backed meeting events, rendered room occupancy and one vault per workspace profile | Proposed; implemented locally |
| [0066](0066-profile-automatic-post-task-learning.md) | Persistent profile consent, bounded post-task curator, inspected candidates and immutable vault notes | Implemented locally |
| [0067](0067-rust-owned-learning-and-profile-artifacts.md) | Rust curator jobs, model-result processing, admission receipts and profile artifact publication | Implemented locally on Unix; Windows artifact support unavailable |
| [0068](0068-pinned-skillspector-inspection.md) | Pinned SkillSpector inspection and explicit skill activation | Accepted; verified macOS 14+ ARM64 preview (0.4.240, 2026-11-09) |
| [0069](0069-ui-only-typescript-and-backend-ownership.md) | UI-only TypeScript and explicit backend ownership | Backend-language destination superseded by ADR 0071; ownership inventory retained |
| [0070](0070-rust-provider-model-discovery.md) | Rust-owned OpenAI-compatible model discovery | Implemented and verified locally in v0.4.242 (2026-11-09). |
| [0071](0071-rust-openai-completion-and-resource-evidence.md) | Completion placement follows measured efficiency | Efficiency-first placement accepted; TypeScript production default |
| [0072](0072-observed-control-hub-and-cooperative-inboxes.md) | Capability-bound observed control and cooperative inboxes | See record for decision scope |
| [0073](0073-automatic-native-skill-context.md) | Bounded automatic Native skill context and truthful preparation receipts | Implemented and verified locally v0.4.260 |
| [0074](0074-deferred-learning-and-workspace-knowledge.md) | Deferred learning and workspace-bound Knowledge | accepted, 2026-11-11. Extends ADRs 0024, 0066 and 0067; placement follows ADR 0071. |
| [0075](0075-idle-team-knowledge-and-office-context.md) | Idle team knowledge and Office source context | accepted, 2026-11-11. Extends ADRs 0073 and 0074. |
| [0076](0076-cross-agent-work-continuity.md) | Reviewed cross-agent work continuity | See record for decision scope |
| [0077](0077-live-skill-marketplace.md) | Independently refreshed skill marketplace | Accepted — 2026-11-12 |
| [0078](0078-observed-workspace-association.md) | Observed workspace association | Accepted — 2026-11-12 |
| [0079](0079-reviewed-cli-handover.md) | Reviewed CLI continuation for observed handovers | Accepted for explicit installed CLI connections; runtime-specific acceptance remains separate |
| [0080](0080-detected-harness-and-native-handover.md) | Detected harness selection and native Antigravity handover | Accepted; isolated live UI verified at v0.4.290; Desktop packaging and context-limit acceptance remain separate |
| [0081](0081-observed-work-memory-and-curation.md) | Scoped observed work memory and curation | Implemented; runtime-specific and full-product acceptance remain separate |
| [0082](0082-global-skill-storage.md) | Global skill storage independent of operating profiles | Accepted (2026-11-12) |
| [0083](0083-team-and-individual-operating-profiles.md) | Team defaults and individual operating profiles | Accepted; implemented and locally verified in v0.4.297 |
| [0084](0084-project-session-browser.md) | Source-project session browsing | Implemented and locally verified through v0.4.301 |
| [0085](0085-native-session-project-roots.md) | Registered project folders for saved Native sessions | Accepted |
| [0086](0086-native-user-skill-learning-sources.md) | Native user skill learning and bounded source reads | Accepted |
| [0087](0087-bounded-self-learning-and-artifact-receipts.md) | Bounded Native/Observe learning, independent artifact confirmations and partial results | Accepted for implementation; final integration validation pending |
| [0088](0088-grounded-knowledge-and-skill-refinement.md) | Grounded wikilinks, correction-aware recall and scoped revision-pinned skill refinement | Implemented locally; live-provider and release acceptance remain separate |
| [0089](0089-operational-work-memory-and-context-reuse.md) | Durable operational memory, per-request recall, learning reuse and recoverable Native tool-context compaction | Implemented locally; live-provider cost/quality and platform acceptance remain separate |
| [0090](0090-repeatable-observe-handover.md) | Pinned active checkpoints, repeatable lineage, stable CLI pairing and capability-bound Hermes creation/resume | Implemented for local review; live vendor and installed Desktop acceptance remain separate |
| [0091](0091-context-optimization-and-learning-recovery.md) | Scoped memory admission, optional Caveman Engine and durable learning recovery without uncertain-effect replay | Implemented v0.4.330; focused local verification, installed-engine/platform acceptance separate |
| [0092](0092-durable-learning-admission.md) | Durable Native/Observe queue before idle, exact source admission and restart-safe snooze | Implemented v0.4.331; focused local verification, CI fixtures deferred |
| [0093](0093-source-grounded-project-knowledge.md) | Explicit Native project-source builds, checked quotations, Obsidian graph and unchanged reuse | Implemented; local and authorized live acceptance verified v0.4.340 |
| [0094](0094-learned-skill-quality-and-evaluation.md) | Generated categories, usage guidance, completeness, duplicate guards and revision-bound synthetic behavior checks | Implemented and locally verified v0.4.348; broader live-provider quality certification separate |
| [0095](0095-unassigned-session-context.md) | Unassigned session context (`workspaceId: string \| null`, zero-grant conversation-only admission, idempotent first-send and reviewed attach) | Implemented and verified locally (Slice A1, v0.4.355; UI via Slice A2 in v0.4.356) |
| [0096](0096-session-first-chat-landing.md) | Session-first Chat landing page for managed hosts, optional profile `landingPage` preference and on-demand 3D Office (amends Phase A1) | Implemented and verified locally (v0.4.356) |
| [0097](0097-durable-schedule-ledger-and-timezones.md) | Host-owned SQLite schedule ledger (`state/schedules.sqlite`), immutable legacy JSON migration backup, crash `unknown` quarantine, split dispatch/turn/verification receipts and per-job IANA timezones | Implemented and verified locally (v0.4.357; packaged OS service acceptance remains separate) |
| [0098](0098-universal-gateway-and-autonomous-reports.md) | Host-owned Universal Gateway SQLite lane (`state/gateway.sqlite`), challenge-confirmed principal linking, deterministic route ACL, durable outbox and canonical workspace autonomous Knowledge/Skills Chat reports | Implemented and verified locally across M0–M3 foundation, Discord, Telegram, and multi-surface fanout (v0.4.358; live platform acceptance and Gateway Settings UI remain separate) |
| [0099](0099-safe-project-provisioning-and-attach.md) | Safe project provisioning and atomic attach (`previewProjectProvision` / `applyProjectProvision`, protected-path and symlink guards, Git dirty/protected-branch acknowledgement, declarative zero-script templates and partial-failure step receipts) | Implemented and verified locally (Slice B, v0.4.359) |
| [0100](0100-os-sandbox-executor-and-exact-approvals.md) | Per-OS fail-closed command sandbox (`macos-seatbelt`, `linux-bwrap`), SHA-256 exact-action approval ledger with effect-time verification/revocation, and explicit command/gate settlement provenance | Implemented and verified locally behind opt-in sandbox gate (Slice C foundation, v0.4.360; full OS/Linux bwrap live acceptance & worker process leasing remain separate) |
| [0102](0102-default-verified-command-execution.md) | App entry points verify the OS command sandbox in the background and enable `run_command` only after both containment probes pass; `EXTALIA_COMMAND_SANDBOX=off` disables it; no plain-shell fallback | Accepted; unit-tested, live OS check pending |
| [0101](0101-whatsapp-conditional-monitoring-adapter.md) | Conditional WhatsApp Cloud API / BSP monitoring adapter (`wa.enabled = false` default, Meta eligibility sign-off, 4-signal allow-list, 24h window & utility templates, dual budget cutoffs, monotonic status webhooks) | Implemented and verified locally with synthetic fixtures (v0.4.362; live Meta WABA sign-off & certification remain separate) |
