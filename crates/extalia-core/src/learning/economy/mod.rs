//! Economy consolidation admission and durable per-project claim ledger (#186 / #182).
//!
//! Pure deterministic evidence selection plus fail-closed admission rules and a caller-owned
//! SQLite claim ledger. Performs no provider calls, vault I/O, timers, or automatic work,
//! and stores only stable identifiers, revisions, digests, and bounded counters.

mod ledger;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::sha256::hex_digest;

pub use ledger::{
    ClaimReservation, DispatchDecision, DispatchLease, EconomyError, EconomyLedger,
    ProjectSnapshot, ReconciliationOutcome, ReconciliationReceipt, RecoveryOutcome,
    ReserveDecision, SettlementOutcome, SettlementReceipt,
};

/// Minimum elapsed UTC quiet time after the latest relevant project change (60 minutes).
pub const QUIET_WINDOW_MS: i64 = 60 * 60 * 1_000;
/// Rolling UTC cooldown after the last automatic paid dispatch start (24 hours).
pub const PAID_COOLDOWN_MS: i64 = 24 * 60 * 60 * 1_000;
/// Default maximum distinct topics selected in one bounded batch.
pub const DEFAULT_MAX_BATCH_TOPICS: usize = 8;
/// Default maximum evidence items selected in one bounded batch.
pub const DEFAULT_MAX_BATCH_ITEMS: usize = 32;
/// Hard upper bound on topics per batch.
pub const MAX_BATCH_TOPICS: usize = 64;
/// Hard upper bound on items per batch.
pub const MAX_BATCH_ITEMS: usize = 256;
/// Maximum UTF-8 byte length of any scope, topic, source, revision, or stance identifier.
pub const MAX_ID_BYTES: usize = 128;
/// Maximum covered `(source_id, revision)` rows persisted per project scope.
pub const MAX_COVERED_SOURCES_PER_PROJECT: usize = 4_096;
/// Maximum candidate items accepted in one selection or evaluation pass.
pub const MAX_CANDIDATES: usize = 4_096;

/// Stable project identity within its owning profile and workspace.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ProjectScope {
    pub profile_id: String,
    pub workspace_id: String,
    pub project_id: String,
}

impl ProjectScope {
    pub fn new(
        profile_id: impl Into<String>,
        workspace_id: impl Into<String>,
        project_id: impl Into<String>,
    ) -> Self {
        Self {
            profile_id: profile_id.into(),
            workspace_id: workspace_id.into(),
            project_id: project_id.into(),
        }
    }

    pub fn is_valid(&self) -> bool {
        is_valid_token(&self.profile_id)
            && is_valid_token(&self.workspace_id)
            && is_valid_token(&self.project_id)
    }
}

/// Original source identifier and revision token/digest (never raw content).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SourceRevision {
    pub source_id: String,
    pub revision: String,
}

impl SourceRevision {
    pub fn new(source_id: impl Into<String>, revision: impl Into<String>) -> Self {
        Self {
            source_id: source_id.into(),
            revision: revision.into(),
        }
    }

    pub fn is_valid(&self) -> bool {
        is_valid_token(&self.source_id) && is_valid_token(&self.revision)
    }
}

/// Coverage key tying a committed original source revision to its exact project scope.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ScopedSourceRevision {
    pub scope: ProjectScope,
    pub source: SourceRevision,
}

/// Provenance of a candidate evidence item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EvidenceOrigin {
    Original,
    Generated,
}

/// Verification support status of a candidate evidence item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EvidenceSupport {
    Verified,
    Unsupported,
    Disputed,
}

/// Metadata-only candidate considered for a bounded Economy batch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceCandidate {
    pub scope: ProjectScope,
    pub topic_id: String,
    pub source: SourceRevision,
    pub origin: EvidenceOrigin,
    pub support: EvidenceSupport,
    /// Optional short stance tag; distinct tags on one topic mark that topic disputed.
    pub claim_stance: Option<String>,
}

impl EvidenceCandidate {
    fn new(
        scope: ProjectScope,
        topic_id: impl Into<String>,
        source: SourceRevision,
        origin: EvidenceOrigin,
        support: EvidenceSupport,
    ) -> Self {
        Self {
            scope,
            topic_id: topic_id.into(),
            source,
            origin,
            support,
            claim_stance: None,
        }
    }

    pub fn verified(
        scope: ProjectScope,
        topic_id: impl Into<String>,
        source: SourceRevision,
    ) -> Self {
        Self::new(
            scope,
            topic_id,
            source,
            EvidenceOrigin::Original,
            EvidenceSupport::Verified,
        )
    }

    pub fn with_stance(mut self, stance: impl Into<String>) -> Self {
        self.claim_stance = Some(stance.into());
        self
    }

    pub fn disputed(
        scope: ProjectScope,
        topic_id: impl Into<String>,
        source: SourceRevision,
    ) -> Self {
        Self::new(
            scope,
            topic_id,
            source,
            EvidenceOrigin::Original,
            EvidenceSupport::Disputed,
        )
    }

    pub fn unsupported(
        scope: ProjectScope,
        topic_id: impl Into<String>,
        source: SourceRevision,
    ) -> Self {
        Self::new(
            scope,
            topic_id,
            source,
            EvidenceOrigin::Original,
            EvidenceSupport::Unsupported,
        )
    }

    pub fn generated(
        scope: ProjectScope,
        topic_id: impl Into<String>,
        source: SourceRevision,
    ) -> Self {
        Self::new(
            scope,
            topic_id,
            source,
            EvidenceOrigin::Generated,
            EvidenceSupport::Verified,
        )
    }
}

/// One selected or overflowed `(topic_id, source)` reference.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SelectedEvidence {
    pub topic_id: String,
    pub source: SourceRevision,
}

/// Topic deferred because original sources disagree or share an ambiguous revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisputedTopic {
    pub topic_id: String,
    pub sources: Vec<SourceRevision>,
}

/// Bounded batch caps applied deterministically during evidence selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchLimits {
    pub max_topics: usize,
    pub max_items: usize,
}

impl Default for BatchLimits {
    fn default() -> Self {
        Self {
            max_topics: DEFAULT_MAX_BATCH_TOPICS,
            max_items: DEFAULT_MAX_BATCH_ITEMS,
        }
    }
}

impl BatchLimits {
    pub fn is_valid(self) -> bool {
        (1..=MAX_BATCH_TOPICS).contains(&self.max_topics)
            && (1..=MAX_BATCH_ITEMS).contains(&self.max_items)
    }
}

/// Deterministic output of [`select_evidence`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceSelection {
    pub selected: Vec<SelectedEvidence>,
    pub overflow: Vec<SelectedEvidence>,
    pub disputed: Vec<DisputedTopic>,
    pub skipped_covered: usize,
    pub skipped_generated: usize,
    pub skipped_unsupported: usize,
    pub skipped_duplicate: usize,
    pub skipped_out_of_scope: usize,
    pub skipped_invalid: usize,
    /// SHA-256 digest binding `scope` and `selected` (empty when `selected` is empty).
    pub batch_digest: String,
}

/// Injected UTC clock sample; unreliable or non-positive samples fail closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClockSample {
    pub now_utc_ms: i64,
    pub reliable: bool,
}

impl ClockSample {
    pub const fn reliable(now_utc_ms: i64) -> Self {
        Self {
            now_utc_ms,
            reliable: true,
        }
    }

    pub const fn unreliable(now_utc_ms: i64) -> Self {
        Self {
            now_utc_ms,
            reliable: false,
        }
    }
}

/// Activity category used to decide whether quiet time resets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ActivityKind {
    RelevantProjectChange,
    BackgroundScan,
    SchedulerWrite,
}

/// Known prior automatic paid-start timing for a project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PaidHistory {
    NeverStarted,
    LastStartUtcMs(i64),
    Unknown,
}

/// Project timing inputs evaluated against an injected [`ClockSample`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimingState {
    pub last_relevant_change_utc_ms: Option<i64>,
    pub paid_history: PaidHistory,
    pub high_water_utc_ms: i64,
}

/// Live authorization and concurrency gates; [`Default`] fails closed.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AdmissionGates {
    pub automation_enabled: bool,
    pub paused_or_snoozed: bool,
    pub access_granted: bool,
    pub grant_generation: u64,
    pub conflicting_work: bool,
}

/// Budget headroom in exact integer micro-units (fails closed when unknown).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BudgetStatus {
    Available {
        remaining_headroom_micros: u64,
        cycle_cost_cap_micros: u64,
    },
    Exhausted,
    Unknown,
}

/// Durable claim lifecycle state stored per project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ClaimState {
    Idle,
    Reserved,
    Dispatching,
    Unknown,
}

impl ClaimState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Reserved => "reserved",
            Self::Dispatching => "dispatching",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "idle" => Some(Self::Idle),
            "reserved" => Some(Self::Reserved),
            "dispatching" => Some(Self::Dispatching),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// Explicit fail-closed reason automatic consolidation cannot proceed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BlockReason {
    MissingScope,
    UnreliableClock,
    MissingTiming,
    UnresolvedEffect,
    ClaimInProgress,
    AutomationDisabled,
    PausedOrSnoozed,
    AccessRevoked,
    GrantChanged,
    ConflictingWork,
    UnknownBudget,
    BudgetUnavailable,
    CostCapChanged,
    InvalidBatchLimits,
    TooManyCandidates,
    BatchChanged,
    CoverageFull,
    OnlyDisputedEvidence,
    NothingToConsolidate,
    QuietWindowActive,
    CooldownActive,
}

/// Inputs required to evaluate, reserve, or recheck authorized dispatch start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionInput {
    pub scope: ProjectScope,
    pub clock: ClockSample,
    pub gates: AdmissionGates,
    pub budget: BudgetStatus,
    pub limits: BatchLimits,
    pub candidates: Vec<EvidenceCandidate>,
}

/// Outcome of a pure or ledger-backed eligibility evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AdmissionOutcome {
    Eligible {
        cost_cap_micros: u64,
    },
    Blocked {
        reason: BlockReason,
        earliest_eligible_utc_ms: Option<i64>,
    },
}

/// Combined admission outcome and deterministic evidence selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionEvaluation {
    pub outcome: AdmissionOutcome,
    pub selection: EvidenceSelection,
}

/// Deterministically selects bounded uncovered verified original evidence for `scope`.
pub fn select_evidence(
    scope: &ProjectScope,
    candidates: &[EvidenceCandidate],
    covered: &[ScopedSourceRevision],
    limits: BatchLimits,
) -> EvidenceSelection {
    let mut out = EvidenceSelection {
        selected: Vec::new(),
        overflow: Vec::new(),
        disputed: Vec::new(),
        skipped_covered: 0,
        skipped_generated: 0,
        skipped_unsupported: 0,
        skipped_duplicate: 0,
        skipped_out_of_scope: 0,
        skipped_invalid: 0,
        batch_digest: String::new(),
    };
    if !scope.is_valid() {
        out.skipped_invalid = candidates.len();
        return out;
    }
    if !limits.is_valid() || candidates.len() > MAX_CANDIDATES {
        return out;
    }

    let covered_set: BTreeSet<&SourceRevision> = covered
        .iter()
        .filter(|e| &e.scope == scope && e.source.is_valid())
        .map(|e| &e.source)
        .collect();

    #[derive(Default)]
    struct Bucket {
        disputed: bool,
        stances: BTreeSet<String>,
        all: BTreeSet<SourceRevision>,
        uncovered: BTreeSet<SourceRevision>,
    }

    let mut topics: BTreeMap<String, Bucket> = BTreeMap::new();
    let mut source_topics: BTreeMap<SourceRevision, BTreeSet<String>> = BTreeMap::new();
    for item in candidates {
        if !item.scope.is_valid()
            || !is_valid_token(&item.topic_id)
            || !item.source.is_valid()
            || item
                .claim_stance
                .as_deref()
                .is_some_and(|s| !is_valid_token(s))
        {
            out.skipped_invalid += 1;
            continue;
        }
        if &item.scope != scope {
            out.skipped_out_of_scope += 1;
            continue;
        }
        if item.origin == EvidenceOrigin::Generated {
            out.skipped_generated += 1;
            continue;
        }
        if item.support == EvidenceSupport::Unsupported {
            out.skipped_unsupported += 1;
            continue;
        }
        let b = topics.entry(item.topic_id.clone()).or_default();
        b.disputed |= item.support == EvidenceSupport::Disputed;
        if let Some(stance) = &item.claim_stance {
            b.stances.insert(stance.clone());
        }
        b.all.insert(item.source.clone());
        if covered_set.contains(&item.source) {
            if item.support == EvidenceSupport::Verified {
                out.skipped_covered += 1;
            }
        } else if !b.uncovered.insert(item.source.clone()) {
            out.skipped_duplicate += 1;
        } else {
            source_topics
                .entry(item.source.clone())
                .or_default()
                .insert(item.topic_id.clone());
        }
    }

    let mut selected_topics: BTreeSet<String> = BTreeSet::new();
    for (topic_id, b) in topics {
        let shares_source = b
            .uncovered
            .iter()
            .any(|src| source_topics.get(src).is_some_and(|ts| ts.len() > 1));
        if b.disputed || b.stances.len() > 1 || shares_source {
            if b.disputed || !b.uncovered.is_empty() {
                out.disputed.push(DisputedTopic {
                    topic_id,
                    sources: b.all.into_iter().collect(),
                });
            }
            continue;
        }
        for source in b.uncovered {
            let fits_topic =
                selected_topics.contains(&topic_id) || selected_topics.len() < limits.max_topics;
            let entry = SelectedEvidence {
                topic_id: topic_id.clone(),
                source,
            };
            if fits_topic && out.selected.len() < limits.max_items {
                selected_topics.insert(topic_id.clone());
                out.selected.push(entry);
            } else {
                out.overflow.push(entry);
            }
        }
    }

    if !out.selected.is_empty() {
        out.batch_digest = compute_batch_digest(scope, &out.selected);
    }
    out
}

/// Evaluates Economy admission rules purely against an injected clock and timing snapshot.
pub fn evaluate_admission(
    input: &AdmissionInput,
    timing: TimingState,
    covered: &[ScopedSourceRevision],
    active_claim: ClaimState,
) -> AdmissionEvaluation {
    let selection = select_evidence(&input.scope, &input.candidates, covered, input.limits);
    let covered_count = if input.scope.is_valid()
        && input.limits.is_valid()
        && input.candidates.len() <= MAX_CANDIDATES
    {
        covered
            .iter()
            .filter(|e| e.scope == input.scope && e.source.is_valid())
            .map(|e| &e.source)
            .collect::<BTreeSet<_>>()
            .len()
    } else {
        0
    };
    let outcome = evaluate_with_selection(input, timing, active_claim, &selection, covered_count);
    AdmissionEvaluation { outcome, selection }
}

pub(crate) fn evaluate_with_selection(
    input: &AdmissionInput,
    timing: TimingState,
    active_claim: ClaimState,
    selection: &EvidenceSelection,
    covered_count: usize,
) -> AdmissionOutcome {
    let blocked = |reason, earliest_eligible_utc_ms| AdmissionOutcome::Blocked {
        reason,
        earliest_eligible_utc_ms,
    };
    let now = input.clock.now_utc_ms;
    if !input.scope.is_valid() {
        return blocked(BlockReason::MissingScope, None);
    }
    if !input.clock.reliable
        || now <= 0
        || timing.high_water_utc_ms < 0
        || now < timing.high_water_utc_ms
    {
        return blocked(BlockReason::UnreliableClock, None);
    }
    match active_claim {
        ClaimState::Unknown => return blocked(BlockReason::UnresolvedEffect, None),
        ClaimState::Reserved | ClaimState::Dispatching => {
            return blocked(BlockReason::ClaimInProgress, None);
        }
        ClaimState::Idle => {}
    }
    if !input.gates.automation_enabled {
        return blocked(BlockReason::AutomationDisabled, None);
    }
    if input.gates.paused_or_snoozed {
        return blocked(BlockReason::PausedOrSnoozed, None);
    }
    if !input.gates.access_granted || input.gates.grant_generation == 0 {
        return blocked(BlockReason::AccessRevoked, None);
    }
    if input.gates.conflicting_work {
        return blocked(BlockReason::ConflictingWork, None);
    }
    let cost_cap_micros = match input.budget {
        BudgetStatus::Unknown => return blocked(BlockReason::UnknownBudget, None),
        BudgetStatus::Exhausted => return blocked(BlockReason::BudgetUnavailable, None),
        BudgetStatus::Available {
            remaining_headroom_micros,
            cycle_cost_cap_micros,
        } if cycle_cost_cap_micros > 0 && remaining_headroom_micros >= cycle_cost_cap_micros => {
            cycle_cost_cap_micros
        }
        BudgetStatus::Available { .. } => return blocked(BlockReason::BudgetUnavailable, None),
    };
    if !input.limits.is_valid() {
        return blocked(BlockReason::InvalidBatchLimits, None);
    }
    if input.candidates.len() > MAX_CANDIDATES {
        return blocked(BlockReason::TooManyCandidates, None);
    }
    let Some(last_change) = timing.last_relevant_change_utc_ms else {
        return blocked(BlockReason::MissingTiming, None);
    };
    if last_change <= 0 || last_change > now {
        return blocked(BlockReason::UnreliableClock, None);
    }
    let Some(quiet_until) = last_change.checked_add(QUIET_WINDOW_MS) else {
        return blocked(BlockReason::UnreliableClock, None);
    };
    let cooldown_until = match timing.paid_history {
        PaidHistory::NeverStarted => None,
        PaidHistory::Unknown => return blocked(BlockReason::MissingTiming, None),
        PaidHistory::LastStartUtcMs(last_start) => {
            if last_start <= 0 || last_start > now {
                return blocked(BlockReason::UnreliableClock, None);
            }
            let Some(until) = last_start.checked_add(PAID_COOLDOWN_MS) else {
                return blocked(BlockReason::UnreliableClock, None);
            };
            Some(until)
        }
    };
    if selection.selected.is_empty() {
        let reason = if selection.disputed.is_empty() {
            BlockReason::NothingToConsolidate
        } else {
            BlockReason::OnlyDisputedEvidence
        };
        return blocked(reason, None);
    }
    let selected_sources = selection
        .selected
        .iter()
        .map(|item| &item.source)
        .collect::<BTreeSet<_>>()
        .len();
    if covered_count.saturating_add(selected_sources) > MAX_COVERED_SOURCES_PER_PROJECT {
        return blocked(BlockReason::CoverageFull, None);
    }
    let earliest = cooldown_until.map_or(quiet_until, |c| c.max(quiet_until));
    if now < earliest {
        let reason = if cooldown_until.is_some_and(|c| c >= quiet_until) {
            BlockReason::CooldownActive
        } else {
            BlockReason::QuietWindowActive
        };
        return blocked(reason, Some(earliest));
    }
    AdmissionOutcome::Eligible { cost_cap_micros }
}

pub(crate) fn is_valid_token(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_ID_BYTES
        && text.trim() == text
        && !text.chars().any(char::is_control)
}

fn hash_fields(fields: &[&[u8]]) -> String {
    let mut buf = Vec::new();
    for field in fields {
        buf.extend_from_slice(&(field.len() as u64).to_be_bytes());
        buf.extend_from_slice(field);
    }
    hex_digest(&buf)
}

pub(crate) fn compute_batch_digest(scope: &ProjectScope, selected: &[SelectedEvidence]) -> String {
    let count = (selected.len() as u64).to_be_bytes();
    let mut fields: Vec<&[u8]> = vec![
        b"economy-batch-v1",
        scope.profile_id.as_bytes(),
        scope.workspace_id.as_bytes(),
        scope.project_id.as_bytes(),
        &count,
    ];
    for item in selected {
        fields.extend_from_slice(&[
            item.topic_id.as_bytes(),
            item.source.source_id.as_bytes(),
            item.source.revision.as_bytes(),
        ]);
    }
    hash_fields(&fields)
}

pub(crate) fn compute_receipt_token(
    scope: &ProjectScope,
    claim_generation: u64,
    batch_digest: &str,
    grant_generation: u64,
    cost_cap_micros: u64,
    reserved_utc_ms: i64,
) -> String {
    hash_fields(&[
        b"economy-receipt-v1",
        scope.profile_id.as_bytes(),
        scope.workspace_id.as_bytes(),
        scope.project_id.as_bytes(),
        &claim_generation.to_be_bytes(),
        batch_digest.as_bytes(),
        &grant_generation.to_be_bytes(),
        &cost_cap_micros.to_be_bytes(),
        &reserved_utc_ms.to_be_bytes(),
    ])
}
