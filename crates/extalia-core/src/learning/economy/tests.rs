//! Economy admission and durable claim ledger tests (#186).
//!
//! Uses only synthetic metadata and per-test temporary SQLite databases cleaned up via RAII.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;

use rusqlite::{Connection, params};

use super::*;
use crate::time::parse_utc;

const PROFILE_A: &str = "profile-alpha";
const PROFILE_B: &str = "profile-beta";
const WORKSPACE_A: &str = "workspace-alpha";
const PROJECT_A: &str = "project-alpha";
const PROJECT_B: &str = "project-beta";
const DEFAULT_COST_CAP: u64 = 1_000;
const DEFAULT_HEADROOM: u64 = 5_000;

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        loop {
            let dir = std::env::temp_dir().join(format!(
                "extalia-economy-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&dir) {
                Ok(()) => return Self(dir),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => panic!("cannot create temporary directory: {error}"),
            }
        }
    }

    fn db_path(&self) -> PathBuf {
        self.0.join("economy.sqlite")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn ts(rfc3339: &str) -> i64 {
    parse_utc(rfc3339).expect("valid UTC timestamp")
}

fn scope(profile_id: &str, workspace_id: &str, project_id: &str) -> ProjectScope {
    ProjectScope::new(profile_id, workspace_id, project_id)
}

fn scope_a() -> ProjectScope {
    scope(PROFILE_A, WORKSPACE_A, PROJECT_A)
}

fn scope_b() -> ProjectScope {
    scope(PROFILE_A, WORKSPACE_A, PROJECT_B)
}

fn scope_other_profile() -> ProjectScope {
    scope(PROFILE_B, WORKSPACE_A, PROJECT_A)
}

fn src(id: &str, rev: &str) -> SourceRevision {
    SourceRevision::new(id, rev)
}

fn verified(project: &ProjectScope, topic: &str, source_id: &str, rev: &str) -> EvidenceCandidate {
    EvidenceCandidate::verified(project.clone(), topic, src(source_id, rev))
}

fn with_stance(mut candidate: EvidenceCandidate, stance: &str) -> EvidenceCandidate {
    candidate.claim_stance = Some(stance.to_string());
    candidate
}

fn disputed(project: &ProjectScope, topic: &str, source_id: &str, rev: &str) -> EvidenceCandidate {
    let mut candidate = verified(project, topic, source_id, rev);
    candidate.support = EvidenceSupport::Disputed;
    candidate
}

fn generated(project: &ProjectScope, topic: &str, source_id: &str, rev: &str) -> EvidenceCandidate {
    let mut candidate = verified(project, topic, source_id, rev);
    candidate.origin = EvidenceOrigin::Generated;
    candidate
}

fn unsupported(
    project: &ProjectScope,
    topic: &str,
    source_id: &str,
    rev: &str,
) -> EvidenceCandidate {
    let mut candidate = verified(project, topic, source_id, rev);
    candidate.support = EvidenceSupport::Unsupported;
    candidate
}

fn open_gates() -> AdmissionGates {
    AdmissionGates {
        automation_enabled: true,
        paused_or_snoozed: false,
        access_granted: true,
        grant_generation: 1,
        conflicting_work: false,
    }
}

fn ok_budget() -> BudgetStatus {
    BudgetStatus::Available {
        remaining_headroom_micros: DEFAULT_HEADROOM,
        cycle_cost_cap_micros: DEFAULT_COST_CAP,
    }
}

fn admission_input(
    project: ProjectScope,
    now_ms: i64,
    candidates: Vec<EvidenceCandidate>,
) -> AdmissionInput {
    AdmissionInput {
        scope: project,
        clock: ClockSample::reliable(now_ms),
        gates: open_gates(),
        budget: ok_budget(),
        limits: BatchLimits::default(),
        candidates,
    }
}

fn settlement_for(lease: &DispatchLease, outcome: SettlementOutcome) -> SettlementReceipt {
    SettlementReceipt {
        scope: lease.scope.clone(),
        receipt_token: lease.receipt_token.clone(),
        batch_digest: lease.batch_digest.clone(),
        grant_generation: lease.grant_generation,
        outcome,
    }
}

fn reserve_and_authorize(
    ledger: &mut EconomyLedger<'_>,
    input: &AdmissionInput,
) -> (ClaimReservation, DispatchLease) {
    let ReserveDecision::Reserved { reservation, .. } = ledger.reserve(input).unwrap() else {
        panic!("expected reservation");
    };
    let DispatchDecision::Authorized { lease } = ledger
        .authorize_dispatch_start(&reservation, input)
        .unwrap()
    else {
        panic!("expected dispatch authorization");
    };
    (reservation, lease)
}

#[test]
fn quiet_window_and_cooldown_exact_boundaries_with_new_edit() {
    let project = scope_a();
    let prev_paid = ts("2026-12-27T11:00:00.000Z");
    let activity_end = ts("2026-12-28T09:00:00.000Z");
    let cooldown_end = prev_paid + PAID_COOLDOWN_MS; // 2026-12-28T11:00:00.000Z
    let candidates = vec![verified(&project, "topic-a", "src-a", "rev-1")];

    let timing = TimingState {
        last_relevant_change_utc_ms: Some(activity_end),
        paid_history: PaidHistory::LastStartUtcMs(prev_paid),
        high_water_utc_ms: activity_end,
    };

    // One millisecond before 24h cooldown ends -> blocked by cooldown.
    let before_cooldown = evaluate_admission(
        &admission_input(project.clone(), cooldown_end - 1, candidates.clone()),
        timing,
        &[],
        ClaimState::Idle,
    );
    assert_eq!(
        before_cooldown.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::CooldownActive,
            earliest_eligible_utc_ms: Some(cooldown_end),
        }
    );

    // Exactly at 24h cooldown end (11:00:00.000Z) -> eligible.
    let at_cooldown = evaluate_admission(
        &admission_input(project.clone(), cooldown_end, candidates.clone()),
        timing,
        &[],
        ClaimState::Idle,
    );
    assert_eq!(
        at_cooldown.outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );

    // Another relevant edit at 10:45 UTC moves earliest start to 11:45 UTC.
    let dir = TempDir::new();
    let mut conn = Connection::open(dir.db_path()).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    let edit_1045 = ts("2026-12-28T10:45:00.000Z");
    let quiet_until = edit_1045 + QUIET_WINDOW_MS; // 11:45:00.000Z

    ledger
        .record_activity(
            &project,
            ActivityKind::RelevantProjectChange,
            activity_end,
            ClockSample::reliable(activity_end),
        )
        .unwrap();
    ledger
        .record_activity(
            &project,
            ActivityKind::RelevantProjectChange,
            edit_1045,
            ClockSample::reliable(edit_1045),
        )
        .unwrap();
    // Background scan and scheduler write later must not move quiet time.
    let scan_time = ts("2026-12-28T11:30:00.000Z");
    for kind in [ActivityKind::BackgroundScan, ActivityKind::SchedulerWrite] {
        ledger
            .record_activity(&project, kind, scan_time, ClockSample::reliable(scan_time))
            .unwrap();
    }
    assert_eq!(
        ledger
            .inspect(&project)
            .unwrap()
            .last_relevant_change_utc_ms,
        Some(edit_1045)
    );

    let before_quiet = ledger
        .evaluate(&admission_input(
            project.clone(),
            quiet_until - 1,
            candidates.clone(),
        ))
        .unwrap();
    assert_eq!(
        before_quiet.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::QuietWindowActive,
            earliest_eligible_utc_ms: Some(quiet_until),
        }
    );

    let at_quiet = ledger
        .evaluate(&admission_input(project, quiet_until, candidates))
        .unwrap();
    assert_eq!(
        at_quiet.outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );
}

#[test]
fn hundred_covered_source_revisions_produce_zero_work() {
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;

    let mut covered = Vec::with_capacity(100);
    let mut candidates = Vec::with_capacity(100);
    for i in 0..100 {
        let source_id = format!("src-{i:03}");
        let rev = format!("rev-{i:03}");
        covered.push(ScopedSourceRevision {
            scope: project.clone(),
            source: src(&source_id, &rev),
        });
        candidates.push(verified(&project, "topic-covered", &source_id, &rev));
    }

    let timing = TimingState {
        last_relevant_change_utc_ms: Some(base),
        paid_history: PaidHistory::NeverStarted,
        high_water_utc_ms: base,
    };
    let eval = evaluate_admission(
        &admission_input(project, now, candidates),
        timing,
        &covered,
        ClaimState::Idle,
    );
    assert_eq!(
        eval.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::NothingToConsolidate,
            earliest_eligible_utc_ms: None,
        }
    );
    assert!(eval.selection.selected.is_empty());
    assert!(eval.selection.batch_digest.is_empty());
    assert_eq!(eval.selection.skipped_covered, 100);
}

#[test]
fn topic_disputes_duplicate_suppression_and_filtering() {
    let project = scope_a();
    let other = scope_b();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;

    let candidates = vec![
        // Disputed via conflicting claim stances on original verified items.
        with_stance(
            verified(&project, "topic-disputed", "src-d1", "r1"),
            "allow",
        ),
        with_stance(verified(&project, "topic-disputed", "src-d2", "r1"), "deny"),
        // Explicitly disputed topic.
        disputed(&project, "topic-explicit", "src-e1", "r1"),
        // Independent verified topic with a duplicate candidate.
        verified(&project, "topic-clean", "src-c1", "r1"),
        verified(&project, "topic-clean", "src-c1", "r1"),
        // Filtered items.
        generated(&project, "topic-clean", "src-gen", "r1"),
        unsupported(&project, "topic-clean", "src-unsup", "r1"),
        verified(&other, "topic-clean", "src-other", "r1"),
        verified(&project, " ", "src-bad-topic", "r1"),
    ];

    let selection = select_evidence(&project, &candidates, &[], BatchLimits::default());
    assert_eq!(selection.selected.len(), 1);
    assert_eq!(selection.selected[0].topic_id, "topic-clean");
    assert_eq!(selection.selected[0].source, src("src-c1", "r1"));
    assert_eq!(selection.disputed.len(), 2);
    assert_eq!(selection.skipped_duplicate, 1);
    assert_eq!(selection.skipped_generated, 1);
    assert_eq!(selection.skipped_unsupported, 1);
    assert_eq!(selection.skipped_out_of_scope, 1);
    assert_eq!(selection.skipped_invalid, 1);
    assert!(!selection.batch_digest.is_empty());

    // When only disputed evidence remains, admission blocks with OnlyDisputedEvidence.
    let timing = TimingState {
        last_relevant_change_utc_ms: Some(base),
        paid_history: PaidHistory::NeverStarted,
        high_water_utc_ms: base,
    };
    let disputed_only = evaluate_admission(
        &admission_input(
            project.clone(),
            now,
            vec![
                with_stance(verified(&project, "topic-disputed", "src-d1", "r1"), "yes"),
                with_stance(verified(&project, "topic-disputed", "src-d2", "r1"), "no"),
            ],
        ),
        timing,
        &[],
        ClaimState::Idle,
    );
    assert_eq!(
        disputed_only.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::OnlyDisputedEvidence,
            earliest_eligible_utc_ms: None,
        }
    );
}

#[test]
fn overflow_and_invalid_scopes_or_limits() {
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;
    let timing = TimingState {
        last_relevant_change_utc_ms: Some(base),
        paid_history: PaidHistory::NeverStarted,
        high_water_utc_ms: base,
    };

    // Bounded batch puts extra items/topics in overflow.
    let candidates = vec![
        verified(&project, "t1", "s1", "r1"),
        verified(&project, "t1", "s2", "r1"),
        verified(&project, "t2", "s3", "r1"),
        verified(&project, "t3", "s4", "r1"),
    ];
    let limits = BatchLimits {
        max_topics: 2,
        max_items: 2,
    };
    let sel = select_evidence(&project, &candidates, &[], limits);
    assert_eq!(sel.selected.len(), 2);
    assert_eq!(sel.overflow.len(), 2);

    // Invalid scope fails closed.
    for bad in [
        scope("", WORKSPACE_A, PROJECT_A),
        scope(" padded", WORKSPACE_A, PROJECT_A),
        scope("bad\nline", WORKSPACE_A, PROJECT_A),
        scope(&"x".repeat(MAX_ID_BYTES + 1), WORKSPACE_A, PROJECT_A),
    ] {
        let eval = evaluate_admission(
            &admission_input(bad.clone(), now, vec![verified(&bad, "t1", "s1", "r1")]),
            timing,
            &[],
            ClaimState::Idle,
        );
        assert_eq!(
            eval.outcome,
            AdmissionOutcome::Blocked {
                reason: BlockReason::MissingScope,
                earliest_eligible_utc_ms: None,
            }
        );
        assert_eq!(eval.selection.skipped_invalid, 1);
    }

    // Invalid batch limits fail closed.
    for bad_limits in [
        BatchLimits {
            max_topics: 0,
            max_items: 1,
        },
        BatchLimits {
            max_topics: MAX_BATCH_TOPICS + 1,
            max_items: 1,
        },
        BatchLimits {
            max_topics: 1,
            max_items: MAX_BATCH_ITEMS + 1,
        },
    ] {
        let mut input = admission_input(
            project.clone(),
            now,
            vec![verified(&project, "t1", "s1", "r1")],
        );
        input.limits = bad_limits;
        let eval = evaluate_admission(&input, timing, &[], ClaimState::Idle);
        assert_eq!(
            eval.outcome,
            AdmissionOutcome::Blocked {
                reason: BlockReason::InvalidBatchLimits,
                earliest_eligible_utc_ms: None,
            }
        );
    }
}

#[test]
fn gates_budget_clock_and_post_reservation_changes_block_dispatch() {
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;
    let timing = TimingState {
        last_relevant_change_utc_ms: Some(base),
        paid_history: PaidHistory::NeverStarted,
        high_water_utc_ms: base,
    };
    let cands = vec![verified(&project, "t1", "s1", "r1")];

    // Default gates fail closed.
    let mut input = admission_input(project.clone(), now, cands.clone());
    input.gates = AdmissionGates::default();
    assert_eq!(
        evaluate_admission(&input, timing, &[], ClaimState::Idle).outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::AutomationDisabled,
            earliest_eligible_utc_ms: None,
        }
    );

    // Paused, revoked, grant_generation == 0, conflicting work.
    for (mutate, expected) in [
        (
            (|g: &mut AdmissionGates| g.paused_or_snoozed = true) as fn(&mut AdmissionGates),
            BlockReason::PausedOrSnoozed,
        ),
        (|g| g.access_granted = false, BlockReason::AccessRevoked),
        (|g| g.grant_generation = 0, BlockReason::AccessRevoked),
        (|g| g.conflicting_work = true, BlockReason::ConflictingWork),
    ] {
        let mut case = admission_input(project.clone(), now, cands.clone());
        mutate(&mut case.gates);
        assert_eq!(
            evaluate_admission(&case, timing, &[], ClaimState::Idle).outcome,
            AdmissionOutcome::Blocked {
                reason: expected,
                earliest_eligible_utc_ms: None,
            }
        );
    }

    // Budget checks.
    for (budget, expected) in [
        (BudgetStatus::Unknown, BlockReason::UnknownBudget),
        (BudgetStatus::Exhausted, BlockReason::BudgetUnavailable),
        (
            BudgetStatus::Available {
                remaining_headroom_micros: 100,
                cycle_cost_cap_micros: 0,
            },
            BlockReason::BudgetUnavailable,
        ),
        (
            BudgetStatus::Available {
                remaining_headroom_micros: DEFAULT_COST_CAP - 1,
                cycle_cost_cap_micros: DEFAULT_COST_CAP,
            },
            BlockReason::BudgetUnavailable,
        ),
    ] {
        let mut case = admission_input(project.clone(), now, cands.clone());
        case.budget = budget;
        assert_eq!(
            evaluate_admission(&case, timing, &[], ClaimState::Idle).outcome,
            AdmissionOutcome::Blocked {
                reason: expected,
                earliest_eligible_utc_ms: None,
            }
        );
    }

    // Unreliable / rolled-back clock and missing timing.
    let mut unreliable = admission_input(project.clone(), now, cands.clone());
    unreliable.clock = ClockSample::unreliable(now);
    assert_eq!(
        evaluate_admission(&unreliable, timing, &[], ClaimState::Idle).outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::UnreliableClock,
            earliest_eligible_utc_ms: None,
        }
    );
    let rollback = admission_input(project.clone(), base - 1, cands.clone());
    assert_eq!(
        evaluate_admission(&rollback, timing, &[], ClaimState::Idle).outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::UnreliableClock,
            earliest_eligible_utc_ms: None,
        }
    );
    assert_eq!(
        evaluate_admission(
            &admission_input(project.clone(), now, cands.clone()),
            TimingState {
                last_relevant_change_utc_ms: None,
                paid_history: PaidHistory::NeverStarted,
                high_water_utc_ms: base,
            },
            &[],
            ClaimState::Idle,
        )
        .outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::MissingTiming,
            earliest_eligible_utc_ms: None,
        }
    );
    assert_eq!(
        evaluate_admission(
            &admission_input(project.clone(), now, cands.clone()),
            TimingState {
                last_relevant_change_utc_ms: Some(base),
                paid_history: PaidHistory::Unknown,
                high_water_utc_ms: base,
            },
            &[],
            ClaimState::Idle,
        )
        .outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::MissingTiming,
            earliest_eligible_utc_ms: None,
        }
    );

    // Reserve, then mutate source, grant, cost cap, and access before authorize_dispatch_start.
    let dir = TempDir::new();
    let mut conn = Connection::open(dir.db_path()).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    ledger
        .record_activity(
            &project,
            ActivityKind::RelevantProjectChange,
            base,
            ClockSample::reliable(base),
        )
        .unwrap();

    let base_input = admission_input(project.clone(), now, cands);
    let ReserveDecision::Reserved { reservation, .. } = ledger.reserve(&base_input).unwrap() else {
        panic!("expected reservation");
    };

    let mut source_changed = base_input.clone();
    source_changed.candidates = vec![verified(&project, "t1", "s1", "r2")];
    assert_eq!(
        ledger
            .authorize_dispatch_start(&reservation, &source_changed)
            .unwrap(),
        DispatchDecision::Blocked {
            reason: BlockReason::BatchChanged,
            earliest_eligible_utc_ms: None,
        }
    );

    let mut grant_changed = base_input.clone();
    grant_changed.gates.grant_generation = 2;
    assert_eq!(
        ledger
            .authorize_dispatch_start(&reservation, &grant_changed)
            .unwrap(),
        DispatchDecision::Blocked {
            reason: BlockReason::GrantChanged,
            earliest_eligible_utc_ms: None,
        }
    );

    let mut cost_changed = base_input.clone();
    cost_changed.budget = BudgetStatus::Available {
        remaining_headroom_micros: DEFAULT_HEADROOM,
        cycle_cost_cap_micros: DEFAULT_COST_CAP + 1,
    };
    assert_eq!(
        ledger
            .authorize_dispatch_start(&reservation, &cost_changed)
            .unwrap(),
        DispatchDecision::Blocked {
            reason: BlockReason::CostCapChanged,
            earliest_eligible_utc_ms: None,
        }
    );

    let mut revoked = base_input.clone();
    revoked.gates.access_granted = false;
    assert_eq!(
        ledger
            .authorize_dispatch_start(&reservation, &revoked)
            .unwrap(),
        DispatchDecision::Blocked {
            reason: BlockReason::AccessRevoked,
            earliest_eligible_utc_ms: None,
        }
    );
}

#[test]
fn no_replay_and_stale_handles_on_cancel_and_reacquire() {
    let dir = TempDir::new();
    let mut conn = Connection::open(dir.db_path()).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;

    ledger
        .record_activity(
            &project,
            ActivityKind::RelevantProjectChange,
            base,
            ClockSample::reliable(base),
        )
        .unwrap();

    let input = admission_input(
        project.clone(),
        now,
        vec![verified(&project, "t1", "s1", "r1")],
    );

    // Reserve -> cancel before start does not consume cooldown and fences old handle.
    let ReserveDecision::Reserved {
        reservation: old_res,
        ..
    } = ledger.reserve(&input).unwrap()
    else {
        panic!("expected first reservation");
    };
    let cancel_fence = ledger.cancel_before_start(&old_res).unwrap();
    assert!(cancel_fence > old_res.claim_generation);
    assert!(matches!(
        ledger.cancel_before_start(&old_res),
        Err(EconomyError::StaleHandle)
    ));
    assert!(matches!(
        ledger.authorize_dispatch_start(&old_res, &input),
        Err(EconomyError::StaleHandle)
    ));
    assert_eq!(
        ledger.inspect(&project).unwrap().last_paid_start_utc_ms,
        None
    );

    // Reacquire succeeds with strictly higher generation; old handle stays stale.
    let ReserveDecision::Reserved {
        reservation: new_res,
        ..
    } = ledger.reserve(&input).unwrap()
    else {
        panic!("expected second reservation");
    };
    assert!(new_res.claim_generation > cancel_fence);
    assert!(matches!(
        ledger.cancel_before_start(&old_res),
        Err(EconomyError::StaleHandle)
    ));

    // Authorize dispatch once; replay and cancel-after-start are rejected.
    let DispatchDecision::Authorized { lease } =
        ledger.authorize_dispatch_start(&new_res, &input).unwrap()
    else {
        panic!("expected dispatch lease");
    };
    assert!(matches!(
        ledger.authorize_dispatch_start(&new_res, &input),
        Err(EconomyError::StaleHandle)
    ));
    assert!(matches!(
        ledger.cancel_before_start(&new_res),
        Err(EconomyError::CannotCancelAfterStart)
    ));

    // Settle rejects out-of-batch source, then accepts valid source once; replay fails.
    let bad_receipt = settlement_for(
        &lease,
        SettlementOutcome::Accepted {
            accepted_sources: vec![src("not-in-batch", "r1")],
        },
    );
    assert!(matches!(
        ledger.settle_dispatch(&lease, &bad_receipt, ClockSample::reliable(now)),
        Err(EconomyError::SourceNotInBatch)
    ));

    let good_receipt = settlement_for(
        &lease,
        SettlementOutcome::Accepted {
            accepted_sources: vec![src("s1", "r1")],
        },
    );
    ledger
        .settle_dispatch(&lease, &good_receipt, ClockSample::reliable(now))
        .unwrap();
    assert!(matches!(
        ledger.settle_dispatch(&lease, &good_receipt, ClockSample::reliable(now)),
        Err(EconomyError::StaleHandle)
    ));
    assert_eq!(ledger.inspect(&project).unwrap().covered_source_count, 1);
}

#[test]
fn concurrent_connections_crash_reopen_blocks_beyond_24h_until_reconciled() {
    let dir = TempDir::new();
    let db_path = dir.db_path();
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;

    {
        let mut conn = Connection::open(&db_path).unwrap();
        let mut ledger = EconomyLedger::open(&mut conn).unwrap();
        ledger
            .record_activity(
                &project,
                ActivityKind::RelevantProjectChange,
                base,
                ClockSample::reliable(base),
            )
            .unwrap();
    }

    let barrier = Arc::new(Barrier::new(2));
    let input = admission_input(
        project.clone(),
        now,
        vec![verified(&project, "t1", "s1", "r1")],
    );

    let mut handles = Vec::new();
    for _ in 0..2 {
        let path = db_path.clone();
        let b = Arc::clone(&barrier);
        let req = input.clone();
        handles.push(thread::spawn(move || {
            let mut conn = Connection::open(&path).unwrap();
            let mut ledger = EconomyLedger::open(&mut conn).unwrap();
            b.wait();
            ledger.reserve(&req).unwrap()
        }));
    }

    let mut reserved = Vec::new();
    let mut blocked = Vec::new();
    for handle in handles {
        match handle.join().unwrap() {
            ReserveDecision::Reserved { reservation, .. } => reserved.push(reservation),
            ReserveDecision::Blocked { reason, .. } => blocked.push(reason),
        }
    }
    assert_eq!(reserved.len(), 1, "exactly one connection wins the claim");
    assert_eq!(blocked, vec![BlockReason::ClaimInProgress]);

    // Winner starts dispatch, then connection closes without settling (crash simulation).
    let winner = reserved.pop().unwrap();
    let started_lease = {
        let mut conn = Connection::open(&db_path).unwrap();
        let mut ledger = EconomyLedger::open(&mut conn).unwrap();
        let DispatchDecision::Authorized { lease } =
            ledger.authorize_dispatch_start(&winner, &input).unwrap()
        else {
            panic!("winner must authorize dispatch");
        };
        lease
    };

    // Reopen fresh connection: recover_after_restart marks claim Unknown.
    let mut conn = Connection::open(&db_path).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    let recovered = ledger.recover_after_restart(&project).unwrap();
    let (token, digest, grant_gen, started_ms) = match recovered {
        RecoveryOutcome::MarkedUnknown {
            receipt_token,
            batch_digest,
            grant_generation,
            started_utc_ms,
        } => (
            receipt_token,
            batch_digest,
            grant_generation,
            started_utc_ms,
        ),
        other => panic!("expected MarkedUnknown, got {other:?}"),
    };
    assert_eq!(token, started_lease.receipt_token);
    assert_eq!(digest, started_lease.batch_digest);
    assert_eq!(grant_gen, started_lease.grant_generation);
    assert_eq!(started_ms, now);

    assert!(matches!(
        ledger.recover_after_restart(&project).unwrap(),
        RecoveryOutcome::StillUnknown { .. }
    ));

    // Even 48 hours later, unresolved effect still blocks admission and reservation.
    let way_later = now + (2 * PAID_COOLDOWN_MS);
    let later_input = admission_input(
        project.clone(),
        way_later,
        vec![verified(&project, "t1", "s1", "r1")],
    );
    assert_eq!(
        ledger.evaluate(&later_input).unwrap().outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::UnresolvedEffect,
            earliest_eligible_utc_ms: None,
        }
    );
    assert!(matches!(
        ledger.reserve(&later_input).unwrap(),
        ReserveDecision::Blocked {
            reason: BlockReason::UnresolvedEffect,
            ..
        }
    ));

    // Mismatched reconciliation receipt fails without clearing Unknown.
    let wrong_receipt = ReconciliationReceipt {
        scope: project.clone(),
        receipt_token: "wrong-token".to_string(),
        batch_digest: digest.clone(),
        grant_generation: grant_gen,
        outcome: ReconciliationOutcome::Rejected,
    };
    assert!(matches!(
        ledger.reconcile_unknown(&wrong_receipt, ClockSample::reliable(way_later)),
        Err(EconomyError::ReceiptMismatch)
    ));
    assert_eq!(
        ledger.inspect(&project).unwrap().claim_state,
        ClaimState::Unknown
    );

    // Matching reconciliation receipt clears Unknown to Idle.
    let ok_receipt = ReconciliationReceipt {
        scope: project.clone(),
        receipt_token: token,
        batch_digest: digest,
        grant_generation: grant_gen,
        outcome: ReconciliationOutcome::Rejected,
    };
    ledger
        .reconcile_unknown(&ok_receipt, ClockSample::reliable(way_later))
        .unwrap();
    assert_eq!(
        ledger.inspect(&project).unwrap().claim_state,
        ClaimState::Idle
    );
    assert!(matches!(
        ledger.reconcile_unknown(&ok_receipt, ClockSample::reliable(way_later)),
        Err(EconomyError::NoUnresolvedEffect)
    ));
    assert_eq!(
        ledger.evaluate(&later_input).unwrap().outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );
}

#[test]
fn reconciliation_rejected_preserves_cooldown_and_other_profiles_proceed() {
    let dir = TempDir::new();
    let mut conn = Connection::open(dir.db_path()).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    let project_a = scope_a();
    let other_profile = scope_other_profile();
    let base = ts("2026-12-28T09:00:00.000Z");
    let start_ms = base + QUIET_WINDOW_MS;

    for project in [&project_a, &other_profile] {
        ledger
            .record_activity(
                project,
                ActivityKind::RelevantProjectChange,
                base,
                ClockSample::reliable(base),
            )
            .unwrap();
    }

    // Reserve, start, and mark Unknown on project_a.
    let input_a = admission_input(
        project_a.clone(),
        start_ms,
        vec![verified(&project_a, "t1", "s1", "r1")],
    );
    let (_, lease_a) = reserve_and_authorize(&mut ledger, &input_a);
    ledger
        .settle_dispatch(
            &lease_a,
            &settlement_for(&lease_a, SettlementOutcome::Unknown),
            ClockSample::reliable(start_ms),
        )
        .unwrap();

    // Another profile's project proceeds independently while project_a is Unknown.
    let input_b = admission_input(
        other_profile.clone(),
        start_ms,
        vec![verified(&other_profile, "t1", "s1", "r1")],
    );
    let ReserveDecision::Reserved { .. } = ledger.reserve(&input_b).unwrap() else {
        panic!("expected independent profile to reserve");
    };

    // Reconcile project_a as Rejected; sources stay uncovered and 24h cooldown remains consumed.
    let reconcile_at = start_ms + 60_000;
    ledger
        .reconcile_unknown(
            &ReconciliationReceipt {
                scope: project_a.clone(),
                receipt_token: lease_a.receipt_token,
                batch_digest: lease_a.batch_digest,
                grant_generation: lease_a.grant_generation,
                outcome: ReconciliationOutcome::Rejected,
            },
            ClockSample::reliable(reconcile_at),
        )
        .unwrap();
    assert_eq!(ledger.inspect(&project_a).unwrap().covered_source_count, 0);

    let cooldown_end = start_ms + PAID_COOLDOWN_MS;
    let before = ledger
        .evaluate(&admission_input(
            project_a.clone(),
            cooldown_end - 1,
            vec![verified(&project_a, "t1", "s1", "r1")],
        ))
        .unwrap();
    assert_eq!(
        before.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::CooldownActive,
            earliest_eligible_utc_ms: Some(cooldown_end),
        }
    );

    let at = ledger
        .evaluate(&admission_input(
            project_a.clone(),
            cooldown_end,
            vec![verified(&project_a, "t1", "s1", "r1")],
        ))
        .unwrap();
    assert_eq!(
        at.outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );
}

#[test]
fn tampered_active_claim_json_and_mutated_reservation_rejected() {
    let dir = TempDir::new();
    let db_path = dir.db_path();
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;
    let input = admission_input(
        project.clone(),
        now,
        vec![verified(&project, "t1", "s1", "r1")],
    );

    let mut conn = Connection::open(&db_path).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    ledger
        .record_activity(
            &project,
            ActivityKind::RelevantProjectChange,
            base,
            ClockSample::reliable(base),
        )
        .unwrap();
    let ReserveDecision::Reserved { reservation, .. } = ledger.reserve(&input).unwrap() else {
        panic!("expected reservation");
    };

    // Mutating reservation.selected in memory must be rejected as BindingMismatch.
    let mut mutated = reservation.clone();
    mutated.selected[0].source = src("substituted", "r1");
    assert!(matches!(
        ledger.authorize_dispatch_start(&mutated, &input),
        Err(EconomyError::BindingMismatch)
    ));

    // Tampering valid JSON inside active_claim_json (substitute source) must be detected as Corrupt.
    let raw_json: String = conn
        .query_row(
            "SELECT active_claim_json FROM economy_project_state
             WHERE profile_id = ?1 AND workspace_id = ?2 AND project_id = ?3",
            params![project.profile_id, project.workspace_id, project.project_id],
            |r| r.get(0),
        )
        .unwrap();
    let mut parsed: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
    parsed["selected"][0]["source"]["source_id"] = serde_json::json!("tampered-src");
    let tampered_json = serde_json::to_string(&parsed).unwrap();
    conn.execute(
        "UPDATE economy_project_state SET active_claim_json = ?1
         WHERE profile_id = ?2 AND workspace_id = ?3 AND project_id = ?4",
        params![
            tampered_json,
            project.profile_id,
            project.workspace_id,
            project.project_id
        ],
    )
    .unwrap();

    let mut reopened = EconomyLedger::open(&mut conn).unwrap();
    assert!(matches!(
        reopened.authorize_dispatch_start(&reservation, &input),
        Err(EconomyError::Corrupt(_))
    ));
}

#[test]
fn cross_topic_shared_source_revision_conservatively_deferred() {
    let project = scope_a();
    let shared = src("shared-src", "r1");
    let candidates = vec![
        verified(&project, "topic-a", &shared.source_id, &shared.revision),
        verified(&project, "topic-b", &shared.source_id, &shared.revision),
        verified(&project, "topic-clean", "independent-src", "r1"),
    ];

    let selection = select_evidence(&project, &candidates, &[], BatchLimits::default());
    assert!(
        selection.selected.iter().all(|item| item.source != shared),
        "ambiguous cross-topic source must not be selected"
    );
    assert!(
        selection
            .selected
            .iter()
            .any(|item| item.topic_id == "topic-clean"
                && item.source == src("independent-src", "r1")),
        "independent evidence must remain selectable"
    );
}

#[test]
fn accepted_settlement_refuses_unselected_and_persists_exact_subset_on_reopen() {
    let dir = TempDir::new();
    let db_path = dir.db_path();
    let project = scope_a();
    let base = ts("2026-12-28T09:00:00.000Z");
    let now = base + QUIET_WINDOW_MS;
    let s1 = src("s1", "r1");
    let s2 = src("s2", "r1");
    let input = admission_input(
        project.clone(),
        now,
        vec![
            verified(&project, "t1", &s1.source_id, &s1.revision),
            verified(&project, "t2", &s2.source_id, &s2.revision),
        ],
    );

    {
        let mut conn = Connection::open(&db_path).unwrap();
        let mut ledger = EconomyLedger::open(&mut conn).unwrap();
        ledger
            .record_activity(
                &project,
                ActivityKind::RelevantProjectChange,
                base,
                ClockSample::reliable(base),
            )
            .unwrap();
        let (_, lease) = reserve_and_authorize(&mut ledger, &input);

        // Unselected source refused without closing or covering anything.
        let bad = settlement_for(
            &lease,
            SettlementOutcome::Accepted {
                accepted_sources: vec![src("unselected", "r1")],
            },
        );
        assert!(matches!(
            ledger.settle_dispatch(&lease, &bad, ClockSample::reliable(now)),
            Err(EconomyError::SourceNotInBatch)
        ));
        assert_eq!(ledger.inspect(&project).unwrap().covered_source_count, 0);

        // Exact subset succeeds and covers only s1.
        let subset = settlement_for(
            &lease,
            SettlementOutcome::Accepted {
                accepted_sources: vec![s1.clone()],
            },
        );
        ledger
            .settle_dispatch(&lease, &subset, ClockSample::reliable(now))
            .unwrap();
    }

    // Reopen fresh connection: only s1 is covered; s2 remains uncovered and selectable.
    let mut conn = Connection::open(&db_path).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    assert_eq!(ledger.inspect(&project).unwrap().covered_source_count, 1);

    let after_cooldown = now + PAID_COOLDOWN_MS;
    let eval = ledger
        .evaluate(&admission_input(
            project.clone(),
            after_cooldown,
            vec![
                verified(&project, "t1", &s1.source_id, &s1.revision),
                verified(&project, "t2", &s2.source_id, &s2.revision),
            ],
        ))
        .unwrap();
    assert_eq!(
        eval.outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );
    assert_eq!(eval.selection.skipped_covered, 1);
    assert_eq!(eval.selection.selected.len(), 1);
    assert_eq!(eval.selection.selected[0].source, s2);
}

#[test]
fn hundred_staggered_sources_defer_until_quiet_then_select_bounded_batch() {
    let dir = TempDir::new();
    let mut conn = Connection::open(dir.db_path()).unwrap();
    let mut ledger = EconomyLedger::open(&mut conn).unwrap();
    let project = scope_a();
    let start = ts("2026-12-28T09:00:00.000Z");
    let step_ms = 2 * 60 * 1_000;

    let mut candidates = Vec::with_capacity(100);
    let mut last_change = start;
    for i in 0..100 {
        last_change = start + i * step_ms;
        ledger
            .record_activity(
                &project,
                ActivityKind::RelevantProjectChange,
                last_change,
                ClockSample::reliable(last_change),
            )
            .unwrap();
        candidates.push(verified(
            &project,
            "topic-stream",
            &format!("stream-src-{i:03}"),
            "r1",
        ));
    }

    let eligible_at = last_change + QUIET_WINDOW_MS;
    let before = ledger
        .evaluate(&admission_input(
            project.clone(),
            eligible_at - 1,
            candidates.clone(),
        ))
        .unwrap();
    assert_eq!(
        before.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::QuietWindowActive,
            earliest_eligible_utc_ms: Some(eligible_at),
        }
    );

    let at = ledger
        .evaluate(&admission_input(project, eligible_at, candidates))
        .unwrap();
    assert_eq!(
        at.outcome,
        AdmissionOutcome::Eligible {
            cost_cap_micros: DEFAULT_COST_CAP,
        }
    );
    assert_eq!(at.selection.selected.len(), DEFAULT_MAX_BATCH_ITEMS);
    assert_eq!(at.selection.overflow.len(), 100 - DEFAULT_MAX_BATCH_ITEMS);
}

#[test]
fn coverage_capacity_cannot_be_spent_twice_or_lost_during_dispatch() {
    let mut db = Connection::open_in_memory().unwrap();
    let mut ledger = EconomyLedger::open(&mut db).unwrap();
    let p = scope_a();
    let now = QUIET_WINDOW_MS + 1;
    let clock = ClockSample::reliable(now);
    ledger
        .record_activity(&p, ActivityKind::RelevantProjectChange, 1, clock)
        .unwrap();
    let covered: Vec<_> = (1..MAX_COVERED_SOURCES_PER_PROJECT)
        .map(|i| src(&format!("existing-{i}"), "1"))
        .collect();
    ledger.record_covered_sources(&p, &covered, clock).unwrap();
    let mut input = admission_input(
        p.clone(),
        now,
        vec![
            verified(&p, "a", "new", "1"),
            verified(&p, "b", "extra", "1"),
        ],
    );
    assert!(matches!(
        ledger.evaluate(&input).unwrap().outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::CoverageFull,
            ..
        }
    ));
    assert!(matches!(
        ledger.reserve(&input).unwrap(),
        ReserveDecision::Blocked {
            reason: BlockReason::CoverageFull,
            ..
        }
    ));
    input.candidates.pop();
    let (_, lease) = reserve_and_authorize(&mut ledger, &input);
    assert!(
        ledger
            .record_covered_sources(&p, &[src("extra", "1")], clock)
            .is_err()
    );
    let receipt = settlement_for(
        &lease,
        SettlementOutcome::Accepted {
            accepted_sources: vec![src("new", "1")],
        },
    );
    ledger.settle_dispatch(&lease, &receipt, clock).unwrap();
    assert_eq!(
        ledger.inspect(&p).unwrap().covered_source_count,
        MAX_COVERED_SOURCES_PER_PROJECT
    );
}

#[test]
fn oversized_input_cannot_hide_a_dispute_beyond_the_limit() {
    let p = scope_a();
    let mut items = vec![verified(&p, "topic", "original", "1"); MAX_CANDIDATES];
    items.push(disputed(&p, "topic", "correction", "1"));
    let mut db = Connection::open_in_memory().unwrap();
    let mut ledger = EconomyLedger::open(&mut db).unwrap();
    let now = QUIET_WINDOW_MS + 1;
    ledger
        .record_activity(
            &p,
            ActivityKind::RelevantProjectChange,
            1,
            ClockSample::reliable(now),
        )
        .unwrap();
    let input = admission_input(p, now, items);
    let decision = ledger.evaluate(&input).unwrap();
    assert!(decision.selection.selected.is_empty());
    assert!(matches!(
        decision.outcome,
        AdmissionOutcome::Blocked {
            reason: BlockReason::TooManyCandidates,
            ..
        }
    ));
    assert_eq!(
        ledger.inspect(&input.scope).unwrap().claim_state,
        ClaimState::Idle
    );
}

#[test]
fn missing_paid_timestamp_on_reopen_cannot_reset_the_allowance() {
    let mut db = Connection::open_in_memory().unwrap();
    let p = scope_a();
    let now = QUIET_WINDOW_MS + 1;
    {
        let mut ledger = EconomyLedger::open(&mut db).unwrap();
        ledger
            .record_activity(
                &p,
                ActivityKind::RelevantProjectChange,
                1,
                ClockSample::reliable(now),
            )
            .unwrap();
        reserve_and_authorize(
            &mut ledger,
            &admission_input(p.clone(), now, vec![verified(&p, "a", "new", "1")]),
        );
    }
    db.execute(
        "UPDATE economy_project_state SET last_paid_start_utc_ms = NULL",
        [],
    )
    .unwrap();
    let mut ledger = EconomyLedger::open(&mut db).unwrap();
    assert!(matches!(
        ledger.recover_after_restart(&p),
        Err(EconomyError::Corrupt(_))
    ));
}
