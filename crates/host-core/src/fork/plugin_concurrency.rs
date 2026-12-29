use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::tool_budget::{AdmissionError, ToolPermit, TOOL_QUEUE_WAIT_MS};

/// Fork override for `MAX_IN_FLIGHT_RPC` in `crates/host-core/src/rpc/mod.rs`.
/// Keeps `RESERVED_CONTROL_SLOTS = 4` -> 60 tool RPC slots aligned with
/// `MAX_SUBAGENT_CONCURRENCY = 50` in `packages/shared/src/subagent-definition.ts`.
pub const FORK_MAX_IN_FLIGHT_RPC: usize = 64;
pub const FORK_PATENT_WORKFLOW_SLOTS: usize = 32;
pub const FORK_FUSION_SEARCH_SLOTS: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForkPluginLane {
    PatentWorkflow,
    FusionSearch,
}

pub fn lane_for_tool(tool_name: &str) -> Option<ForkPluginLane> {
    if tool_name.starts_with("plugin_local_patent_workflow_") {
        Some(ForkPluginLane::PatentWorkflow)
    } else if tool_name.starts_with("plugin_local_fusion_search_") {
        Some(ForkPluginLane::FusionSearch)
    } else {
        None
    }
}

#[derive(Debug)]
pub struct ForkPluginPermit {
    _permit: OwnedSemaphorePermit,
    pub wait_ms: u64,
    pub initial_wait_reason: &'static str,
}

pub struct ForkPluginBudget {
    patent_workflow: Arc<Semaphore>,
    fusion_search: Arc<Semaphore>,
}

impl ForkPluginBudget {
    pub fn new(patent_slots: usize, fusion_slots: usize) -> Self {
        Self {
            patent_workflow: Arc::new(Semaphore::new(patent_slots)),
            fusion_search: Arc::new(Semaphore::new(fusion_slots)),
        }
    }

    pub fn default_budget() -> Self {
        Self::new(FORK_PATENT_WORKFLOW_SLOTS, FORK_FUSION_SEARCH_SLOTS)
    }

    pub fn global() -> &'static ForkPluginBudget {
        static GLOBAL: OnceLock<ForkPluginBudget> = OnceLock::new();
        GLOBAL.get_or_init(Self::default_budget)
    }

    fn semaphore(&self, lane: ForkPluginLane) -> Arc<Semaphore> {
        match lane {
            ForkPluginLane::PatentWorkflow => Arc::clone(&self.patent_workflow),
            ForkPluginLane::FusionSearch => Arc::clone(&self.fusion_search),
        }
    }

    pub async fn acquire(&self, lane: ForkPluginLane) -> Result<ForkPluginPermit, AdmissionError> {
        self.acquire_with_timeout(lane, Duration::from_millis(TOOL_QUEUE_WAIT_MS))
            .await
    }

    pub async fn acquire_with_timeout(
        &self,
        lane: ForkPluginLane,
        wait: Duration,
    ) -> Result<ForkPluginPermit, AdmissionError> {
        let sem = self.semaphore(lane);
        let initial_wait_reason = if sem.available_permits() == 0 {
            "capacity"
        } else {
            "none"
        };
        let started = Instant::now();
        match tokio::time::timeout(wait, sem.acquire_owned()).await {
            Ok(Ok(permit)) => Ok(ForkPluginPermit {
                _permit: permit,
                wait_ms: started.elapsed().as_millis() as u64,
                initial_wait_reason,
            }),
            Ok(Err(_)) | Err(_) => Err(AdmissionError::QueueWaitTimeout),
        }
    }
}

pub fn global() -> &'static ForkPluginBudget {
    ForkPluginBudget::global()
}

pub enum AdmittedToolPermit {
    Standard(Arc<ToolPermit>),
    Fork(ForkPluginPermit),
}

impl AdmittedToolPermit {
    pub fn wait_ms(&self) -> u64 {
        match self {
            Self::Standard(permit) => permit.wait_ms,
            Self::Fork(permit) => permit.wait_ms,
        }
    }

    pub fn initial_wait_reason(&self) -> &'static str {
        match self {
            Self::Standard(permit) => permit.initial_wait_reason,
            Self::Fork(permit) => permit.initial_wait_reason,
        }
    }

    pub fn standard_permit(&self) -> Option<Arc<ToolPermit>> {
        match self {
            Self::Standard(permit) => Some(Arc::clone(permit)),
            Self::Fork(_) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lane_for_tool_matches_fork_plugins_and_ignores_others() {
        assert_eq!(
            lane_for_tool("plugin_local_patent_workflow_pw_application"),
            Some(ForkPluginLane::PatentWorkflow)
        );
        assert_eq!(
            lane_for_tool("plugin_local_patent_workflow_pw_reader_coord"),
            Some(ForkPluginLane::PatentWorkflow)
        );
        assert_eq!(
            lane_for_tool("plugin_local_fusion_search_fusion_full_text"),
            Some(ForkPluginLane::FusionSearch)
        );
        assert_eq!(
            lane_for_tool("plugin_local_fusion_search_fusion_boolean_search"),
            Some(ForkPluginLane::FusionSearch)
        );
        assert_eq!(lane_for_tool("plugin_local_patent_workflow"), None);
        assert_eq!(lane_for_tool("plugin_local_fusion_search"), None);
        assert_eq!(lane_for_tool("plugin_other_tool"), None);
        assert_eq!(lane_for_tool("Read"), None);
        assert_eq!(lane_for_tool("Bash"), None);
        assert_eq!(lane_for_tool("Task"), None);
        assert_eq!(lane_for_tool(""), None);
    }

    #[tokio::test]
    async fn patent_workflow_admits_32_and_blocks_33rd_until_drop() {
        let budget = Arc::new(ForkPluginBudget::default_budget());
        let mut permits = Vec::with_capacity(FORK_PATENT_WORKFLOW_SLOTS);
        for _ in 0..FORK_PATENT_WORKFLOW_SLOTS {
            let permit = budget
                .acquire_with_timeout(ForkPluginLane::PatentWorkflow, Duration::from_millis(50))
                .await
                .expect("slot within 32 patent_workflow permits must admit immediately");
            assert_eq!(permit.initial_wait_reason, "none");
            permits.push(permit);
        }

        let wait_budget = Arc::clone(&budget);
        let waiting = tokio::spawn(async move {
            wait_budget
                .acquire_with_timeout(ForkPluginLane::PatentWorkflow, Duration::from_secs(2))
                .await
        });

        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(
            !waiting.is_finished(),
            "33rd patent_workflow request must stay blocked while 32 permits are held"
        );

        drop(permits.pop());

        let granted = waiting
            .await
            .expect("waiting task should join")
            .expect("33rd request should be admitted once a permit drops");
        assert_eq!(granted.initial_wait_reason, "capacity");
        assert!(granted.wait_ms >= 10);
    }

    #[tokio::test]
    async fn fusion_search_admits_24_and_blocks_25th_until_drop() {
        let budget = Arc::new(ForkPluginBudget::default_budget());
        let mut permits = Vec::with_capacity(FORK_FUSION_SEARCH_SLOTS);
        for _ in 0..FORK_FUSION_SEARCH_SLOTS {
            let permit = budget
                .acquire_with_timeout(ForkPluginLane::FusionSearch, Duration::from_millis(50))
                .await
                .expect("slot within 24 fusion_search permits must admit immediately");
            assert_eq!(permit.initial_wait_reason, "none");
            permits.push(permit);
        }

        let wait_budget = Arc::clone(&budget);
        let waiting = tokio::spawn(async move {
            wait_budget
                .acquire_with_timeout(ForkPluginLane::FusionSearch, Duration::from_secs(2))
                .await
        });

        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(
            !waiting.is_finished(),
            "25th fusion_search request must stay blocked while 24 permits are held"
        );

        drop(permits.pop());

        let granted = waiting
            .await
            .expect("waiting task should join")
            .expect("25th request should be admitted once a permit drops");
        assert_eq!(granted.initial_wait_reason, "capacity");
        assert!(granted.wait_ms >= 10);
    }

    #[tokio::test]
    async fn lane_isolation_full_fusion_search_never_blocks_patent_workflow() {
        let budget = ForkPluginBudget::default_budget();
        let mut fusion_permits = Vec::with_capacity(FORK_FUSION_SEARCH_SLOTS);
        for _ in 0..FORK_FUSION_SEARCH_SLOTS {
            fusion_permits.push(
                budget
                    .acquire_with_timeout(ForkPluginLane::FusionSearch, Duration::from_millis(50))
                    .await
                    .expect("fusion_search permit should be granted"),
            );
        }

        let pw_permit = budget
            .acquire_with_timeout(ForkPluginLane::PatentWorkflow, Duration::from_millis(50))
            .await
            .expect("exhausted fusion_search lane must never block patent_workflow");
        assert_eq!(pw_permit.initial_wait_reason, "none");
        drop(pw_permit);
        drop(fusion_permits);
    }

    #[tokio::test]
    async fn timeout_returns_queue_wait_timeout_when_lane_stays_full() {
        let budget = ForkPluginBudget::new(1, 1);
        let _pw_held = budget
            .acquire_with_timeout(ForkPluginLane::PatentWorkflow, Duration::from_millis(50))
            .await
            .expect("first patent_workflow permit succeeds");
        let _fs_held = budget
            .acquire_with_timeout(ForkPluginLane::FusionSearch, Duration::from_millis(50))
            .await
            .expect("first fusion_search permit succeeds");

        let pw_err = budget
            .acquire_with_timeout(ForkPluginLane::PatentWorkflow, Duration::from_millis(20))
            .await
            .expect_err("full patent_workflow lane should time out");
        assert!(matches!(pw_err, AdmissionError::QueueWaitTimeout));

        let fs_err = budget
            .acquire_with_timeout(ForkPluginLane::FusionSearch, Duration::from_millis(20))
            .await
            .expect_err("full fusion_search lane should time out");
        assert!(matches!(fs_err, AdmissionError::QueueWaitTimeout));
    }
}
