/**
 * Outstanding Queue Reconciliation Patch Generator — Types
 * 
 * Reconciles cancelled/limbo tasks still counted as active.
 * Emits deterministic patch list for queue cleanup.
 */

export const SCHEMA_VERSION = '1.0.0';

// ============================================================================
// Input Types
// ============================================================================

/**
 * Task status in the outstanding queue
 */
export type TaskStatus = 
  | 'pending'      // Awaiting acceptance
  | 'accepted'     // Operator accepted, work in progress
  | 'submitted'    // Work submitted, awaiting review
  | 'cancelled'    // Explicitly cancelled
  | 'expired'      // Deadline passed without submission
  | 'refused'      // Operator refused the task
  | 'unknown';     // Status unclear or missing

/**
 * Single task record from the outstanding queue
 */
export interface TaskRecord {
  task_id: string;
  status: TaskStatus;
  owner_id?: string;           // Operator assigned (may be missing)
  created_at: string;          // ISO 8601
  accepted_at?: string;        // When operator accepted
  last_activity_at?: string;   // Last update timestamp
  deadline?: string;           // Task deadline
  cancelled_at?: string;       // When cancelled (if applicable)
  cancellation_reason?: string;
  refusal_reason?: string;
  reward_pft?: number;
}

/**
 * Input to the reconciliation module
 */
export interface ReconciliationInput {
  tasks: TaskRecord[];
  as_of?: string;              // Evaluation timestamp (defaults to now)
}

// ============================================================================
// Output Types
// ============================================================================

/**
 * Reconciliation action taxonomy
 */
export type ReconAction = 
  | 'keep_active'           // Genuinely active, no change needed
  | 'clear_cancelled'       // Remove from active queue (cancelled/refused)
  | 'clear_expired'         // Remove from active queue (deadline passed)
  | 'escalate_stale'        // Flag for manual review (accepted but stale)
  | 'resolve_unknown_owner' // Needs owner assignment or cleanup
  | 'no_action';            // Low priority, leave as-is

/**
 * Proposed state after reconciliation
 */
export type ProposedState = 
  | 'archived_cancelled'
  | 'archived_expired'
  | 'archived_refused'
  | 'pending_review'
  | 'pending_reassignment'
  | 'active'
  | 'unchanged';

/**
 * Reason codes for reconciliation decisions
 */
export type ReasonCode = 
  | 'CANCELLED_EXPLICIT'       // Task was explicitly cancelled
  | 'CANCELLED_LIMBO'          // Status is cancelled but still in active queue
  | 'EXPIRED_DEADLINE'         // Deadline passed without submission
  | 'EXPIRED_NO_DEADLINE'      // No deadline but created >30 days ago, never accepted
  | 'REFUSED_EXPLICIT'         // Operator refused
  | 'STALE_ACCEPTED'           // Accepted >15 days ago, no activity
  | 'STALE_PENDING'            // Pending >30 days, never accepted
  | 'UNKNOWN_OWNER'            // No owner_id assigned
  | 'OWNER_MISSING_ACTIVITY'   // Has owner but no activity timestamps
  | 'FRESH_ACTIVE'             // Recently active, keep as-is
  | 'NORMAL_PENDING'           // Normal pending task
  | 'SUBMITTED_AWAITING';      // Submitted, waiting for review

/**
 * Priority band for processing order
 */
export type PriorityBand = 'critical' | 'high' | 'medium' | 'low';

/**
 * Single reconciliation patch
 */
export interface ReconciliationPatch {
  task_id: string;
  current_status: TaskStatus;
  recommended_action: ReconAction;
  proposed_state: ProposedState;
  reason_codes: ReasonCode[];
  safe_to_apply: boolean;          // Can be auto-applied without human review
  requires_human_reason?: string;  // Why human review needed
  
  // Context for reviewers
  owner_id?: string;
  created_at: string;
  last_activity_at?: string;
  days_since_created: number;
  days_since_activity?: number;
  days_until_deadline?: number;
  reward_pft?: number;
  
  // Sorting
  priority: number;                // 0-100, higher = more urgent
  priority_band: PriorityBand;
  sort_keys: {
    priority: number;
    created_at: string;
    task_id: string;
  };
  
  validation_warnings: string[];
}

/**
 * Reconciliation output
 */
export interface ReconciliationOutput {
  generated_at: string;
  as_of: string;
  version: string;
  patches: ReconciliationPatch[];
  summary: {
    total_tasks: number;
    by_action: Record<ReconAction, number>;
    by_proposed_state: Record<ProposedState, number>;
    safe_to_apply_count: number;
    requires_human_count: number;
  };
}

// ============================================================================
// Thresholds
// ============================================================================

export interface ReconciliationThresholds {
  stale_accepted_days: number;     // Days after acceptance with no activity
  stale_pending_days: number;      // Days pending without acceptance
  expired_no_deadline_days: number; // Days to treat no-deadline pending as expired
}

export const DEFAULT_THRESHOLDS: ReconciliationThresholds = {
  stale_accepted_days: 15,
  stale_pending_days: 30,
  expired_no_deadline_days: 30,
};
