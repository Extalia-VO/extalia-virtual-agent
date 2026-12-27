//! Durable per-project SQLite claim ledger for Economy consolidation (#186).
//!
//! Uses a caller-supplied dedicated [`rusqlite::Connection`] and executes every mutation
//! inside a `BEGIN IMMEDIATE` transaction without touching `core.sqlite`.

use std::collections::BTreeSet;
use std::fmt;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use super::{
    ActivityKind, AdmissionEvaluation, AdmissionInput, AdmissionOutcome, BlockReason, ClaimState,
    ClockSample, EvidenceSelection, MAX_COVERED_SOURCES_PER_PROJECT, PaidHistory, ProjectScope,
    ScopedSourceRevision, SelectedEvidence, SourceRevision, TimingState, compute_batch_digest,
    compute_receipt_token, evaluate_with_selection, select_evidence,
};

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS economy_project_state (
    profile_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    fence_generation INTEGER NOT NULL CHECK (fence_generation >= 0),
    high_water_utc_ms INTEGER NOT NULL CHECK (high_water_utc_ms >= 0),
    last_relevant_change_utc_ms INTEGER,
    last_paid_start_utc_ms INTEGER,
    claim_state TEXT NOT NULL CHECK (claim_state IN ('idle', 'reserved', 'dispatching', 'unknown')),
    active_claim_json TEXT,
    CHECK ((claim_state = 'idle' AND active_claim_json IS NULL)
        OR (claim_state != 'idle' AND active_claim_json IS NOT NULL)),
    PRIMARY KEY (profile_id, workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS economy_covered_sources (
    profile_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    covered_utc_ms INTEGER NOT NULL CHECK (covered_utc_ms > 0),
    PRIMARY KEY (profile_id, workspace_id, project_id, source_id, revision)
);";

/// Errors returned by [`EconomyLedger`] operations (generic, no raw content or paths).
#[derive(Debug)]
pub enum EconomyError {
    InvalidScope,
    InvalidInput(&'static str),
    UnreliableClock,
    StaleHandle,
    BindingMismatch,
    CannotCancelAfterStart,
    NoUnresolvedEffect,
    ReceiptMismatch,
    SourceNotInBatch,
    CapacityExceeded,
    Corrupt(&'static str),
    Sqlite(rusqlite::Error),
}

impl fmt::Display for EconomyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidScope => f.write_str("invalid economy project scope"),
            Self::InvalidInput(msg) => write!(f, "invalid economy input: {msg}"),
            Self::UnreliableClock => f.write_str("unreliable or rolled-back UTC clock"),
            Self::StaleHandle => f.write_str("stale or fenced economy claim handle"),
            Self::BindingMismatch => f.write_str("claim handle binding mismatch"),
            Self::CannotCancelAfterStart => f.write_str("cannot cancel without pre-start proof"),
            Self::NoUnresolvedEffect => f.write_str("no unresolved economy effect to reconcile"),
            Self::ReceiptMismatch => f.write_str("receipt does not match active claim"),
            Self::SourceNotInBatch => f.write_str("accepted source is not in the bound batch"),
            Self::CapacityExceeded => f.write_str("economy ledger capacity bound exceeded"),
            Self::Corrupt(msg) => write!(f, "corrupt economy ledger state: {msg}"),
            Self::Sqlite(_) => f.write_str("economy ledger database operation failed"),
        }
    }
}

impl std::error::Error for EconomyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Sqlite(source) => Some(source),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for EconomyError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

/// Durable pre-start reservation handle bound to one scope, batch, cost cap, and grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaimReservation {
    pub scope: ProjectScope,
    pub claim_generation: u64,
    pub grant_generation: u64,
    pub batch_digest: String,
    pub selected: Vec<SelectedEvidence>,
    pub cost_cap_micros: u64,
    pub reserved_utc_ms: i64,
    pub receipt_token: String,
}

/// One-time authorized dispatch handle created only after atomic pre-start recheck.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchLease {
    pub scope: ProjectScope,
    pub dispatch_generation: u64,
    pub grant_generation: u64,
    pub batch_digest: String,
    pub selected: Vec<SelectedEvidence>,
    pub cost_cap_micros: u64,
    pub started_utc_ms: i64,
    pub receipt_token: String,
}

/// Result of [`EconomyLedger::reserve`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReserveDecision {
    Reserved {
        reservation: ClaimReservation,
        selection: EvidenceSelection,
    },
    Blocked {
        reason: BlockReason,
        earliest_eligible_utc_ms: Option<i64>,
        selection: EvidenceSelection,
    },
}

/// Result of [`EconomyLedger::authorize_dispatch_start`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum DispatchDecision {
    Authorized {
        lease: DispatchLease,
    },
    Blocked {
        reason: BlockReason,
        earliest_eligible_utc_ms: Option<i64>,
    },
}

/// Settlement outcome for an active [`DispatchLease`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SettlementOutcome {
    Accepted {
        accepted_sources: Vec<SourceRevision>,
    },
    Rejected,
    Unknown,
}

/// Matching receipt required to settle an active dispatch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettlementReceipt {
    pub scope: ProjectScope,
    pub receipt_token: String,
    pub batch_digest: String,
    pub grant_generation: u64,
    pub outcome: SettlementOutcome,
}

/// Outcome for reconciling a persisted [`ClaimState::Unknown`] effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReconciliationOutcome {
    Accepted {
        accepted_sources: Vec<SourceRevision>,
    },
    Rejected,
}

/// Matching receipt required to clear an unresolved effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconciliationReceipt {
    pub scope: ProjectScope,
    pub receipt_token: String,
    pub batch_digest: String,
    pub grant_generation: u64,
    pub outcome: ReconciliationOutcome,
}

/// Result of [`EconomyLedger::recover_after_restart`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RecoveryOutcome {
    Idle,
    ReleasedUnstarted {
        prior_generation: u64,
        fence_generation: u64,
    },
    MarkedUnknown {
        receipt_token: String,
        batch_digest: String,
        grant_generation: u64,
        started_utc_ms: i64,
    },
    StillUnknown {
        receipt_token: String,
        batch_digest: String,
        grant_generation: u64,
        started_utc_ms: i64,
    },
}

/// Metadata-only snapshot of one project's durable Economy state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectSnapshot {
    pub scope: ProjectScope,
    pub fence_generation: u64,
    pub high_water_utc_ms: i64,
    pub last_relevant_change_utc_ms: Option<i64>,
    pub last_paid_start_utc_ms: Option<i64>,
    pub claim_state: ClaimState,
    pub active_claim_generation: Option<u64>,
    pub active_receipt_token: Option<String>,
    pub active_batch_digest: Option<String>,
    pub active_grant_generation: Option<u64>,
    pub active_cost_cap_micros: Option<u64>,
    pub active_started_utc_ms: Option<i64>,
    pub covered_source_count: usize,
}

#[derive(Clone, Serialize, Deserialize)]
struct ActiveClaim {
    scope: ProjectScope,
    generation: u64,
    grant_generation: u64,
    batch_digest: String,
    selected: Vec<SelectedEvidence>,
    cost_cap_micros: u64,
    reserved_utc_ms: i64,
    started_utc_ms: Option<i64>,
    receipt_token: String,
}

struct ProjectRow {
    fence_generation: u64,
    high_water_utc_ms: i64,
    last_relevant_change_utc_ms: Option<i64>,
    last_paid_start_utc_ms: Option<i64>,
    claim_state: ClaimState,
    active: Option<ActiveClaim>,
}

impl ProjectRow {
    fn idle() -> Self {
        Self {
            fence_generation: 0,
            high_water_utc_ms: 0,
            last_relevant_change_utc_ms: None,
            last_paid_start_utc_ms: None,
            claim_state: ClaimState::Idle,
            active: None,
        }
    }

    fn timing(&self) -> TimingState {
        TimingState {
            last_relevant_change_utc_ms: self.last_relevant_change_utc_ms,
            paid_history: self
                .last_paid_start_utc_ms
                .map_or(PaidHistory::NeverStarted, PaidHistory::LastStartUtcMs),
            high_water_utc_ms: self.high_water_utc_ms,
        }
    }
}

/// Durable per-project Economy ledger backed by a caller-supplied SQLite connection.
pub struct EconomyLedger<'c> {
    conn: &'c mut Connection,
}

impl<'c> EconomyLedger<'c> {
    /// Initializes Economy tables on a dedicated SQLite connection under an immediate lock.
    pub fn open(conn: &'c mut Connection) -> Result<Self, EconomyError> {
        conn.busy_timeout(BUSY_TIMEOUT)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA_SQL)?;
        tx.commit()?;
        Ok(Self { conn })
    }

    /// Records project activity; only [`ActivityKind::RelevantProjectChange`] moves quiet time.
    pub fn record_activity(
        &mut self,
        scope: &ProjectScope,
        kind: ActivityKind,
        activity_utc_ms: i64,
        clock: ClockSample,
    ) -> Result<(), EconomyError> {
        require_scope(scope)?;
        if !clock.reliable
            || clock.now_utc_ms <= 0
            || activity_utc_ms <= 0
            || activity_utc_ms > clock.now_utc_ms
        {
            return Err(EconomyError::UnreliableClock);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, scope)?.unwrap_or_else(ProjectRow::idle);
        if clock.now_utc_ms < row.high_water_utc_ms {
            return Err(EconomyError::UnreliableClock);
        }
        row.high_water_utc_ms = row.high_water_utc_ms.max(clock.now_utc_ms);
        if kind == ActivityKind::RelevantProjectChange {
            row.last_relevant_change_utc_ms = Some(
                row.last_relevant_change_utc_ms
                    .map_or(activity_utc_ms, |prev| prev.max(activity_utc_ms)),
            );
        }
        save_row(&tx, scope, &row)?;
        tx.commit()?;
        Ok(())
    }

    /// Records committed covered original source revisions for `scope` (bounded).
    pub fn record_covered_sources(
        &mut self,
        scope: &ProjectScope,
        sources: &[SourceRevision],
        clock: ClockSample,
    ) -> Result<usize, EconomyError> {
        require_scope(scope)?;
        if !clock.reliable || clock.now_utc_ms <= 0 {
            return Err(EconomyError::UnreliableClock);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, scope)?.unwrap_or_else(ProjectRow::idle);
        if clock.now_utc_ms < row.high_water_utc_ms {
            return Err(EconomyError::UnreliableClock);
        }
        if matches!(
            row.claim_state,
            ClaimState::Dispatching | ClaimState::Unknown
        ) {
            return Err(EconomyError::CapacityExceeded);
        }
        let inserted = insert_covered(&tx, scope, sources, clock.now_utc_ms)?;
        row.high_water_utc_ms = row.high_water_utc_ms.max(clock.now_utc_ms);
        save_row(&tx, scope, &row)?;
        tx.commit()?;
        Ok(inserted)
    }

    /// Reads the current durable snapshot for `scope`.
    pub fn inspect(&mut self, scope: &ProjectScope) -> Result<ProjectSnapshot, EconomyError> {
        require_scope(scope)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let row = load_row(&tx, scope)?.unwrap_or_else(ProjectRow::idle);
        let a = row.active.as_ref();
        Ok(ProjectSnapshot {
            scope: scope.clone(),
            fence_generation: row.fence_generation,
            high_water_utc_ms: row.high_water_utc_ms,
            last_relevant_change_utc_ms: row.last_relevant_change_utc_ms,
            last_paid_start_utc_ms: row.last_paid_start_utc_ms,
            claim_state: row.claim_state,
            active_claim_generation: a.map(|c| c.generation),
            active_receipt_token: a.map(|c| c.receipt_token.clone()),
            active_batch_digest: a.map(|c| c.batch_digest.clone()),
            active_grant_generation: a.map(|c| c.grant_generation),
            active_cost_cap_micros: a.map(|c| c.cost_cap_micros),
            active_started_utc_ms: a.and_then(|c| c.started_utc_ms),
            covered_source_count: count_covered(&tx, scope)?,
        })
    }

    /// Evaluates current admission eligibility against persisted state without mutating.
    pub fn evaluate(
        &mut self,
        input: &AdmissionInput,
    ) -> Result<AdmissionEvaluation, EconomyError> {
        if !input.scope.is_valid() {
            return Ok(AdmissionEvaluation {
                outcome: AdmissionOutcome::Blocked {
                    reason: BlockReason::MissingScope,
                    earliest_eligible_utc_ms: None,
                },
                selection: select_evidence(&input.scope, &input.candidates, &[], input.limits),
            });
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let row = load_row(&tx, &input.scope)?.unwrap_or_else(ProjectRow::idle);
        let covered = load_covered(&tx, &input.scope)?;
        let selection = select_evidence(&input.scope, &input.candidates, &covered, input.limits);
        let outcome = evaluate_with_selection(
            input,
            row.timing(),
            row.claim_state,
            &selection,
            covered.len(),
        );
        Ok(AdmissionEvaluation { outcome, selection })
    }

    /// Atomically checks eligibility and acquires a pre-start reservation under immediate lock.
    pub fn reserve(&mut self, input: &AdmissionInput) -> Result<ReserveDecision, EconomyError> {
        if !input.scope.is_valid() {
            return Ok(ReserveDecision::Blocked {
                reason: BlockReason::MissingScope,
                earliest_eligible_utc_ms: None,
                selection: select_evidence(&input.scope, &input.candidates, &[], input.limits),
            });
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, &input.scope)?.unwrap_or_else(ProjectRow::idle);
        let covered = load_covered(&tx, &input.scope)?;
        let selection = select_evidence(&input.scope, &input.candidates, &covered, input.limits);
        let cost_cap_micros = match evaluate_with_selection(
            input,
            row.timing(),
            row.claim_state,
            &selection,
            covered.len(),
        ) {
            AdmissionOutcome::Eligible { cost_cap_micros } => cost_cap_micros,
            AdmissionOutcome::Blocked {
                reason,
                earliest_eligible_utc_ms,
            } => {
                return Ok(ReserveDecision::Blocked {
                    reason,
                    earliest_eligible_utc_ms,
                    selection,
                });
            }
        };
        let claim_generation = next_fence(row.fence_generation)?;
        let reserved_utc_ms = input.clock.now_utc_ms;
        let receipt_token = compute_receipt_token(
            &input.scope,
            claim_generation,
            &selection.batch_digest,
            input.gates.grant_generation,
            cost_cap_micros,
            reserved_utc_ms,
        );
        row.fence_generation = claim_generation;
        row.high_water_utc_ms = row.high_water_utc_ms.max(reserved_utc_ms);
        row.claim_state = ClaimState::Reserved;
        row.active = Some(ActiveClaim {
            scope: input.scope.clone(),
            generation: claim_generation,
            grant_generation: input.gates.grant_generation,
            batch_digest: selection.batch_digest.clone(),
            selected: selection.selected.clone(),
            cost_cap_micros,
            reserved_utc_ms,
            started_utc_ms: None,
            receipt_token: receipt_token.clone(),
        });
        save_row(&tx, &input.scope, &row)?;
        tx.commit()?;
        Ok(ReserveDecision::Reserved {
            reservation: ClaimReservation {
                scope: input.scope.clone(),
                claim_generation,
                grant_generation: input.gates.grant_generation,
                batch_digest: selection.batch_digest.clone(),
                selected: selection.selected.clone(),
                cost_cap_micros,
                reserved_utc_ms,
                receipt_token,
            },
            selection,
        })
    }

    /// Cancels a reservation using durable state proof that dispatch never started.
    pub fn cancel_before_start(
        &mut self,
        reservation: &ClaimReservation,
    ) -> Result<u64, EconomyError> {
        require_scope(&reservation.scope)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, &reservation.scope)?.ok_or(EconomyError::StaleHandle)?;
        match row.claim_state {
            ClaimState::Idle => return Err(EconomyError::StaleHandle),
            ClaimState::Dispatching | ClaimState::Unknown => {
                return Err(EconomyError::CannotCancelAfterStart);
            }
            ClaimState::Reserved => {}
        }
        let active = row
            .active
            .as_ref()
            .ok_or(EconomyError::Corrupt("missing active"))?;
        if active.started_utc_ms.is_some() {
            return Err(EconomyError::CannotCancelAfterStart);
        }
        verify_reservation(reservation, active)?;
        row.fence_generation = next_fence(row.fence_generation)?;
        row.claim_state = ClaimState::Idle;
        row.active = None;
        save_row(&tx, &reservation.scope, &row)?;
        tx.commit()?;
        Ok(row.fence_generation)
    }

    /// Atomically rechecks eligibility and exact bindings, then authorizes one-time dispatch.
    pub fn authorize_dispatch_start(
        &mut self,
        reservation: &ClaimReservation,
        input: &AdmissionInput,
    ) -> Result<DispatchDecision, EconomyError> {
        require_scope(&reservation.scope)?;
        require_scope(&input.scope)?;
        if input.scope != reservation.scope {
            return Err(EconomyError::BindingMismatch);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, &reservation.scope)?.ok_or(EconomyError::StaleHandle)?;
        if row.claim_state != ClaimState::Reserved {
            return Err(EconomyError::StaleHandle);
        }
        let active = row
            .active
            .as_ref()
            .ok_or(EconomyError::Corrupt("missing active"))?;
        if active.started_utc_ms.is_some() {
            return Err(EconomyError::StaleHandle);
        }
        verify_reservation(reservation, active)?;

        let covered = load_covered(&tx, &reservation.scope)?;
        let selection = select_evidence(&input.scope, &input.candidates, &covered, input.limits);
        let cost_cap = match evaluate_with_selection(
            input,
            row.timing(),
            ClaimState::Idle,
            &selection,
            covered.len(),
        ) {
            AdmissionOutcome::Eligible { cost_cap_micros } => cost_cap_micros,
            AdmissionOutcome::Blocked {
                reason,
                earliest_eligible_utc_ms,
            } => {
                return Ok(DispatchDecision::Blocked {
                    reason,
                    earliest_eligible_utc_ms,
                });
            }
        };
        let block = |reason| {
            Ok(DispatchDecision::Blocked {
                reason,
                earliest_eligible_utc_ms: None,
            })
        };
        if input.gates.grant_generation != active.grant_generation {
            return block(BlockReason::GrantChanged);
        }
        if cost_cap != active.cost_cap_micros {
            return block(BlockReason::CostCapChanged);
        }
        if selection.batch_digest != active.batch_digest {
            return block(BlockReason::BatchChanged);
        }
        let now = input.clock.now_utc_ms;
        if now < active.reserved_utc_ms {
            return block(BlockReason::UnreliableClock);
        }

        let mut started = active.clone();
        let dispatch_generation = next_fence(row.fence_generation)?;
        started.generation = dispatch_generation;
        started.started_utc_ms = Some(now);
        row.fence_generation = dispatch_generation;
        row.high_water_utc_ms = row.high_water_utc_ms.max(now);
        row.last_paid_start_utc_ms = Some(now);
        row.claim_state = ClaimState::Dispatching;
        row.active = Some(started.clone());
        save_row(&tx, &reservation.scope, &row)?;
        tx.commit()?;

        Ok(DispatchDecision::Authorized {
            lease: DispatchLease {
                scope: started.scope,
                dispatch_generation,
                grant_generation: started.grant_generation,
                batch_digest: started.batch_digest,
                selected: started.selected,
                cost_cap_micros: started.cost_cap_micros,
                started_utc_ms: now,
                receipt_token: started.receipt_token,
            },
        })
    }

    /// Settles an active [`DispatchLease`] with a matching receipt.
    pub fn settle_dispatch(
        &mut self,
        lease: &DispatchLease,
        receipt: &SettlementReceipt,
        clock: ClockSample,
    ) -> Result<u64, EconomyError> {
        require_scope(&lease.scope)?;
        require_scope(&receipt.scope)?;
        if !clock.reliable || clock.now_utc_ms <= 0 {
            return Err(EconomyError::UnreliableClock);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, &lease.scope)?.ok_or(EconomyError::StaleHandle)?;
        if clock.now_utc_ms < row.high_water_utc_ms || clock.now_utc_ms < lease.started_utc_ms {
            return Err(EconomyError::UnreliableClock);
        }
        if row.claim_state != ClaimState::Dispatching {
            return Err(EconomyError::StaleHandle);
        }
        let active = row
            .active
            .as_ref()
            .ok_or(EconomyError::Corrupt("missing active"))?;
        if active.generation != lease.dispatch_generation {
            return Err(EconomyError::StaleHandle);
        }
        if active.receipt_token != lease.receipt_token
            || active.batch_digest != lease.batch_digest
            || active.selected != lease.selected
            || active.grant_generation != lease.grant_generation
            || active.cost_cap_micros != lease.cost_cap_micros
            || active.started_utc_ms != Some(lease.started_utc_ms)
        {
            return Err(EconomyError::BindingMismatch);
        }
        if receipt.scope != lease.scope
            || receipt.receipt_token != active.receipt_token
            || receipt.batch_digest != active.batch_digest
            || receipt.grant_generation != active.grant_generation
        {
            return Err(EconomyError::ReceiptMismatch);
        }
        let fence = next_fence(row.fence_generation)?;
        row.fence_generation = fence;
        row.high_water_utc_ms = row.high_water_utc_ms.max(clock.now_utc_ms);
        match &receipt.outcome {
            SettlementOutcome::Accepted { accepted_sources } => {
                verify_sources_in_batch(accepted_sources, &active.selected)?;
                insert_covered(&tx, &lease.scope, accepted_sources, clock.now_utc_ms)?;
                row.claim_state = ClaimState::Idle;
                row.active = None;
            }
            SettlementOutcome::Rejected => {
                row.claim_state = ClaimState::Idle;
                row.active = None;
            }
            SettlementOutcome::Unknown => row.claim_state = ClaimState::Unknown,
        }
        save_row(&tx, &lease.scope, &row)?;
        tx.commit()?;
        Ok(fence)
    }

    /// Reconciles persisted state after restart without replaying started work.
    pub fn recover_after_restart(
        &mut self,
        scope: &ProjectScope,
    ) -> Result<RecoveryOutcome, EconomyError> {
        require_scope(scope)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut row) = load_row(&tx, scope)? else {
            return Ok(RecoveryOutcome::Idle);
        };
        let outcome = match row.claim_state {
            ClaimState::Idle => RecoveryOutcome::Idle,
            ClaimState::Reserved => {
                let prior_generation = row
                    .active
                    .as_ref()
                    .ok_or(EconomyError::Corrupt("missing active"))?
                    .generation;
                let fence_generation = next_fence(row.fence_generation)?;
                row.fence_generation = fence_generation;
                row.claim_state = ClaimState::Idle;
                row.active = None;
                save_row(&tx, scope, &row)?;
                RecoveryOutcome::ReleasedUnstarted {
                    prior_generation,
                    fence_generation,
                }
            }
            ClaimState::Dispatching => {
                let a = row
                    .active
                    .as_ref()
                    .ok_or(EconomyError::Corrupt("missing active"))?;
                let started_utc_ms = a
                    .started_utc_ms
                    .ok_or(EconomyError::Corrupt("missing start"))?;
                let out = RecoveryOutcome::MarkedUnknown {
                    receipt_token: a.receipt_token.clone(),
                    batch_digest: a.batch_digest.clone(),
                    grant_generation: a.grant_generation,
                    started_utc_ms,
                };
                row.fence_generation = next_fence(row.fence_generation)?;
                row.claim_state = ClaimState::Unknown;
                save_row(&tx, scope, &row)?;
                out
            }
            ClaimState::Unknown => {
                let a = row
                    .active
                    .as_ref()
                    .ok_or(EconomyError::Corrupt("missing active"))?;
                let started_utc_ms = a
                    .started_utc_ms
                    .ok_or(EconomyError::Corrupt("missing start"))?;
                RecoveryOutcome::StillUnknown {
                    receipt_token: a.receipt_token.clone(),
                    batch_digest: a.batch_digest.clone(),
                    grant_generation: a.grant_generation,
                    started_utc_ms,
                }
            }
        };
        tx.commit()?;
        Ok(outcome)
    }

    /// Reconciles a persisted [`ClaimState::Unknown`] effect using a matching receipt.
    pub fn reconcile_unknown(
        &mut self,
        receipt: &ReconciliationReceipt,
        clock: ClockSample,
    ) -> Result<u64, EconomyError> {
        require_scope(&receipt.scope)?;
        if !clock.reliable || clock.now_utc_ms <= 0 {
            return Err(EconomyError::UnreliableClock);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = load_row(&tx, &receipt.scope)?.ok_or(EconomyError::NoUnresolvedEffect)?;
        if clock.now_utc_ms < row.high_water_utc_ms {
            return Err(EconomyError::UnreliableClock);
        }
        if row.claim_state != ClaimState::Unknown {
            return Err(EconomyError::NoUnresolvedEffect);
        }
        let active = row
            .active
            .as_ref()
            .ok_or(EconomyError::Corrupt("missing active"))?;
        if receipt.receipt_token != active.receipt_token
            || receipt.batch_digest != active.batch_digest
            || receipt.grant_generation != active.grant_generation
        {
            return Err(EconomyError::ReceiptMismatch);
        }
        if let ReconciliationOutcome::Accepted { accepted_sources } = &receipt.outcome {
            verify_sources_in_batch(accepted_sources, &active.selected)?;
            insert_covered(&tx, &receipt.scope, accepted_sources, clock.now_utc_ms)?;
        }
        let fence = next_fence(row.fence_generation)?;
        row.fence_generation = fence;
        row.high_water_utc_ms = row.high_water_utc_ms.max(clock.now_utc_ms);
        row.claim_state = ClaimState::Idle;
        row.active = None;
        save_row(&tx, &receipt.scope, &row)?;
        tx.commit()?;
        Ok(fence)
    }
}

fn require_scope(scope: &ProjectScope) -> Result<(), EconomyError> {
    scope
        .is_valid()
        .then_some(())
        .ok_or(EconomyError::InvalidScope)
}

fn verify_reservation(r: &ClaimReservation, a: &ActiveClaim) -> Result<(), EconomyError> {
    if a.generation != r.claim_generation {
        return Err(EconomyError::StaleHandle);
    }
    if a.receipt_token != r.receipt_token
        || a.batch_digest != r.batch_digest
        || a.selected != r.selected
        || a.grant_generation != r.grant_generation
        || a.cost_cap_micros != r.cost_cap_micros
        || a.reserved_utc_ms != r.reserved_utc_ms
    {
        return Err(EconomyError::BindingMismatch);
    }
    Ok(())
}

fn verify_sources_in_batch(
    accepted: &[SourceRevision],
    bound: &[SelectedEvidence],
) -> Result<(), EconomyError> {
    let allowed: BTreeSet<&SourceRevision> = bound.iter().map(|i| &i.source).collect();
    for source in accepted {
        if !source.is_valid() || !allowed.contains(source) {
            return Err(EconomyError::SourceNotInBatch);
        }
    }
    Ok(())
}

fn next_fence(current: u64) -> Result<u64, EconomyError> {
    let next = current
        .checked_add(1)
        .ok_or(EconomyError::CapacityExceeded)?;
    i64::try_from(next).map_err(|_| EconomyError::CapacityExceeded)?;
    Ok(next)
}

fn load_row(
    tx: &Transaction<'_>,
    scope: &ProjectScope,
) -> Result<Option<ProjectRow>, EconomyError> {
    let raw = tx
        .query_row(
            "SELECT fence_generation, high_water_utc_ms, last_relevant_change_utc_ms,
                    last_paid_start_utc_ms, claim_state, active_claim_json
             FROM economy_project_state
             WHERE profile_id = ?1 AND workspace_id = ?2 AND project_id = ?3",
            params![scope.profile_id, scope.workspace_id, scope.project_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((fence, high_water, last_change, last_paid, state_str, active_json)) = raw else {
        return Ok(None);
    };
    let fence_generation =
        u64::try_from(fence).map_err(|_| EconomyError::Corrupt("fence_generation"))?;
    if high_water < 0 {
        return Err(EconomyError::Corrupt("high_water_utc_ms"));
    }
    let claim_state = ClaimState::parse(&state_str).ok_or(EconomyError::Corrupt("claim_state"))?;
    let active = match (claim_state, active_json) {
        (ClaimState::Idle, None) => None,
        (ClaimState::Idle, Some(_)) => return Err(EconomyError::Corrupt("idle row has active")),
        (_, None) => return Err(EconomyError::Corrupt("active row missing json")),
        (state, Some(json)) => {
            let claim: ActiveClaim =
                serde_json::from_str(&json).map_err(|_| EconomyError::Corrupt("active json"))?;
            let started_invalid = match state {
                ClaimState::Reserved => claim.started_utc_ms.is_some(),
                ClaimState::Dispatching | ClaimState::Unknown => !matches!(
                    claim.started_utc_ms,
                    Some(started) if started > 0 && last_paid == Some(started)
                ),
                ClaimState::Idle => true,
            };
            if claim.scope != *scope
                || claim.generation > fence_generation
                || compute_batch_digest(&claim.scope, &claim.selected) != claim.batch_digest
                || started_invalid
            {
                return Err(EconomyError::Corrupt("inconsistent active claim"));
            }
            Some(claim)
        }
    };
    Ok(Some(ProjectRow {
        fence_generation,
        high_water_utc_ms: high_water,
        last_relevant_change_utc_ms: last_change,
        last_paid_start_utc_ms: last_paid,
        claim_state,
        active,
    }))
}

fn save_row(
    tx: &Transaction<'_>,
    scope: &ProjectScope,
    row: &ProjectRow,
) -> Result<(), EconomyError> {
    let fence = i64::try_from(row.fence_generation).map_err(|_| EconomyError::CapacityExceeded)?;
    let active_json = row
        .active
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| EconomyError::Corrupt("encode active claim"))?;
    tx.execute(
        "INSERT INTO economy_project_state
            (profile_id, workspace_id, project_id, fence_generation, high_water_utc_ms,
             last_relevant_change_utc_ms, last_paid_start_utc_ms, claim_state, active_claim_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(profile_id, workspace_id, project_id) DO UPDATE SET
            fence_generation = excluded.fence_generation,
            high_water_utc_ms = excluded.high_water_utc_ms,
            last_relevant_change_utc_ms = excluded.last_relevant_change_utc_ms,
            last_paid_start_utc_ms = excluded.last_paid_start_utc_ms,
            claim_state = excluded.claim_state,
            active_claim_json = excluded.active_claim_json",
        params![
            scope.profile_id,
            scope.workspace_id,
            scope.project_id,
            fence,
            row.high_water_utc_ms,
            row.last_relevant_change_utc_ms,
            row.last_paid_start_utc_ms,
            row.claim_state.as_str(),
            active_json,
        ],
    )?;
    Ok(())
}

fn count_covered(tx: &Transaction<'_>, scope: &ProjectScope) -> Result<usize, EconomyError> {
    let n: i64 = tx.query_row(
        "SELECT COUNT(*) FROM economy_covered_sources
         WHERE profile_id = ?1 AND workspace_id = ?2 AND project_id = ?3",
        params![scope.profile_id, scope.workspace_id, scope.project_id],
        |r| r.get(0),
    )?;
    usize::try_from(n).map_err(|_| EconomyError::Corrupt("covered count"))
}

fn load_covered(
    tx: &Transaction<'_>,
    scope: &ProjectScope,
) -> Result<Vec<ScopedSourceRevision>, EconomyError> {
    let mut stmt = tx.prepare(
        "SELECT source_id, revision FROM economy_covered_sources
         WHERE profile_id = ?1 AND workspace_id = ?2 AND project_id = ?3
         ORDER BY source_id ASC, revision ASC",
    )?;
    let rows = stmt.query_map(
        params![scope.profile_id, scope.workspace_id, scope.project_id],
        |r| {
            Ok(SourceRevision::new(
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
            ))
        },
    )?;
    let mut covered = Vec::new();
    for item in rows {
        covered.push(ScopedSourceRevision {
            scope: scope.clone(),
            source: item?,
        });
    }
    Ok(covered)
}

fn insert_covered(
    tx: &Transaction<'_>,
    scope: &ProjectScope,
    sources: &[SourceRevision],
    covered_utc_ms: i64,
) -> Result<usize, EconomyError> {
    let mut existing = count_covered(tx, scope)?;
    let mut inserted = 0usize;
    let mut stmt = tx.prepare(
        "INSERT OR IGNORE INTO economy_covered_sources
            (profile_id, workspace_id, project_id, source_id, revision, covered_utc_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for source in sources {
        if !source.is_valid() {
            return Err(EconomyError::InvalidInput("invalid source revision"));
        }
        let changed = stmt.execute(params![
            scope.profile_id,
            scope.workspace_id,
            scope.project_id,
            source.source_id,
            source.revision,
            covered_utc_ms,
        ])?;
        if changed > 0 {
            existing += 1;
            if existing > MAX_COVERED_SOURCES_PER_PROJECT {
                return Err(EconomyError::CapacityExceeded);
            }
            inserted += 1;
        }
    }
    Ok(inserted)
}
