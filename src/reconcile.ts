/**
 * Outstanding Queue Reconciliation Patch Generator
 * 
 * Accepts outstanding task records and emits a deterministic JSON
 * reconciliation patch list with recommended state transitions,
 * reason codes, and safe_to_apply flags.
 * 
 * @module reconcile
 */

import {
  type ReconciliationInput,
  type ReconciliationOutput,
  type ReconciliationThresholds,
  type ReconciliationPatch,
  type TaskRecord,
  type TaskStatus,
  type ReconAction,
  type ProposedState,
  type ReasonCode,
  type PriorityBand,
  DEFAULT_THRESHOLDS,
  SCHEMA_VERSION,
} from './types.js';

// ============================================================================
// Validation
// ============================================================================

function isValidISODate(str: string): boolean {
  const d = new Date(str);
  return !isNaN(d.getTime());
}

function validateInput(
  input: ReconciliationInput,
  asOf: Date
): Map<string, string[]> {
  const warnings = new Map<string, string[]>();
  const taskIds = new Set<string>();
  
  const addWarning = (taskId: string, msg: string) => {
    if (!warnings.has(taskId)) warnings.set(taskId, []);
    warnings.get(taskId)!.push(msg);
  };
  
  for (const task of input.tasks) {
    // Duplicate ID check
    if (taskIds.has(task.task_id)) {
      addWarning(task.task_id, `Duplicate task_id: ${task.task_id}`);
    }
    taskIds.add(task.task_id);
    
    // Timestamp validation
    if (!isValidISODate(task.created_at)) {
      addWarning(task.task_id, `Invalid created_at: ${task.created_at}`);
    } else if (new Date(task.created_at) > asOf) {
      addWarning(task.task_id, `Future-dated created_at: ${task.created_at}`);
    }
    
    if (task.last_activity_at && !isValidISODate(task.last_activity_at)) {
      addWarning(task.task_id, `Invalid last_activity_at: ${task.last_activity_at}`);
    }
    
    if (task.deadline && !isValidISODate(task.deadline)) {
      addWarning(task.task_id, `Invalid deadline: ${task.deadline}`);
    }
    
    // Status validation
    const validStatuses: TaskStatus[] = ['pending', 'accepted', 'submitted', 'cancelled', 'expired', 'refused', 'unknown'];
    if (!validStatuses.includes(task.status)) {
      addWarning(task.task_id, `Invalid status: ${task.status}`);
    }
  }
  
  return warnings;
}

// ============================================================================
// Classification
// ============================================================================

function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24));
}

function classifyTask(
  task: TaskRecord,
  asOf: Date,
  thresholds: ReconciliationThresholds
): {
  action: ReconAction;
  state: ProposedState;
  reasons: ReasonCode[];
  safeToApply: boolean;
  humanReason?: string;
  priority: number;
} {
  const reasons: ReasonCode[] = [];
  
  const createdDate = isValidISODate(task.created_at) ? new Date(task.created_at) : null;
  const activityDate = task.last_activity_at && isValidISODate(task.last_activity_at) 
    ? new Date(task.last_activity_at) : null;
  const deadlineDate = task.deadline && isValidISODate(task.deadline)
    ? new Date(task.deadline) : null;
  const acceptedDate = task.accepted_at && isValidISODate(task.accepted_at)
    ? new Date(task.accepted_at) : null;
  
  const daysSinceCreated = createdDate ? daysBetween(createdDate, asOf) : 0;
  const daysSinceActivity = activityDate ? daysBetween(activityDate, asOf) : undefined;
  const daysUntilDeadline = deadlineDate ? daysBetween(asOf, deadlineDate) : undefined;
  const daysSinceAccepted = acceptedDate ? daysBetween(acceptedDate, asOf) : undefined;
  
  // =========================================================================
  // Priority 1: Cancelled/Refused — Clear from active queue
  // =========================================================================
  
  if (task.status === 'cancelled') {
    reasons.push('CANCELLED_EXPLICIT');
    if (daysSinceCreated > 0) reasons.push('CANCELLED_LIMBO');
    return {
      action: 'clear_cancelled',
      state: 'archived_cancelled',
      reasons,
      safeToApply: true,  // Cancelled tasks can be auto-archived
      priority: 80,
    };
  }
  
  if (task.status === 'refused') {
    reasons.push('REFUSED_EXPLICIT');
    return {
      action: 'clear_cancelled',
      state: 'archived_refused',
      reasons,
      safeToApply: true,
      priority: 75,
    };
  }
  
  // =========================================================================
  // Priority 2: Expired — Deadline passed
  // =========================================================================
  
  if (task.status === 'expired') {
    reasons.push('EXPIRED_DEADLINE');
    return {
      action: 'clear_expired',
      state: 'archived_expired',
      reasons,
      safeToApply: true,
      priority: 70,
    };
  }
  
  // Check if deadline passed but status not updated
  if (deadlineDate && asOf > deadlineDate && task.status !== 'submitted') {
    reasons.push('EXPIRED_DEADLINE');
    return {
      action: 'clear_expired',
      state: 'archived_expired',
      reasons,
      safeToApply: true,
      priority: 70,
    };
  }
  
  // =========================================================================
  // Priority 3: Unknown owner — Needs assignment
  // =========================================================================
  
  if (!task.owner_id && task.status === 'accepted') {
    reasons.push('UNKNOWN_OWNER');
    return {
      action: 'resolve_unknown_owner',
      state: 'pending_reassignment',
      reasons,
      safeToApply: false,
      humanReason: 'Accepted task has no assigned owner',
      priority: 85,
    };
  }
  
  if (!task.owner_id && task.status === 'submitted') {
    reasons.push('UNKNOWN_OWNER');
    return {
      action: 'resolve_unknown_owner',
      state: 'pending_review',
      reasons,
      safeToApply: false,
      humanReason: 'Submitted task has no owner — cannot attribute work',
      priority: 90,
    };
  }
  
  // =========================================================================
  // Priority 4: Stale accepted — No activity
  // =========================================================================
  
  if (task.status === 'accepted') {
    // Check for missing activity data
    if (!activityDate && !acceptedDate) {
      reasons.push('OWNER_MISSING_ACTIVITY');
      return {
        action: 'escalate_stale',
        state: 'pending_review',
        reasons,
        safeToApply: false,
        humanReason: 'Accepted task has no activity timestamps',
        priority: 60,
      };
    }
    
    const relevantDays = daysSinceActivity ?? daysSinceAccepted ?? daysSinceCreated;
    if (relevantDays >= thresholds.stale_accepted_days) {
      reasons.push('STALE_ACCEPTED');
      return {
        action: 'escalate_stale',
        state: 'pending_review',
        reasons,
        safeToApply: false,
        humanReason: `No activity for ${relevantDays} days (threshold: ${thresholds.stale_accepted_days})`,
        priority: 55,
      };
    }
    
    // Fresh accepted task
    reasons.push('FRESH_ACTIVE');
    return {
      action: 'keep_active',
      state: 'active',
      reasons,
      safeToApply: true,
      priority: 10,
    };
  }
  
  // =========================================================================
  // Priority 5: Stale pending — Never accepted
  // =========================================================================
  
  if (task.status === 'pending') {
    // No deadline and very old
    if (!deadlineDate && daysSinceCreated >= thresholds.expired_no_deadline_days) {
      reasons.push('EXPIRED_NO_DEADLINE');
      reasons.push('STALE_PENDING');
      return {
        action: 'clear_expired',
        state: 'archived_expired',
        reasons,
        safeToApply: false,  // May want human review before expiring
        humanReason: `Pending ${daysSinceCreated} days with no deadline — likely abandoned`,
        priority: 40,
      };
    }
    
    if (daysSinceCreated >= thresholds.stale_pending_days) {
      reasons.push('STALE_PENDING');
      return {
        action: 'escalate_stale',
        state: 'pending_review',
        reasons,
        safeToApply: false,
        humanReason: `Pending ${daysSinceCreated} days without acceptance`,
        priority: 35,
      };
    }
    
    // Normal pending task
    reasons.push('NORMAL_PENDING');
    return {
      action: 'no_action',
      state: 'unchanged',
      reasons,
      safeToApply: true,
      priority: 5,
    };
  }
  
  // =========================================================================
  // Priority 6: Submitted — Awaiting review
  // =========================================================================
  
  if (task.status === 'submitted') {
    reasons.push('SUBMITTED_AWAITING');
    return {
      action: 'keep_active',
      state: 'active',
      reasons,
      safeToApply: true,
      priority: 20,
    };
  }
  
  // =========================================================================
  // Default: Unknown status
  // =========================================================================
  
  return {
    action: 'resolve_unknown_owner',
    state: 'pending_review',
    reasons: ['UNKNOWN_OWNER'],
    safeToApply: false,
    humanReason: `Unknown task status: ${task.status}`,
    priority: 50,
  };
}

// ============================================================================
// Patch Generation
// ============================================================================

function generatePatch(
  task: TaskRecord,
  asOf: Date,
  thresholds: ReconciliationThresholds,
  warnings: string[]
): ReconciliationPatch {
  const { action, state, reasons, safeToApply, humanReason, priority } = 
    classifyTask(task, asOf, thresholds);
  
  const createdDate = isValidISODate(task.created_at) ? new Date(task.created_at) : asOf;
  const activityDate = task.last_activity_at && isValidISODate(task.last_activity_at)
    ? new Date(task.last_activity_at) : undefined;
  const deadlineDate = task.deadline && isValidISODate(task.deadline)
    ? new Date(task.deadline) : undefined;
  
  const daysSinceCreated = daysBetween(createdDate, asOf);
  const daysSinceActivity = activityDate ? daysBetween(activityDate, asOf) : undefined;
  const daysUntilDeadline = deadlineDate ? daysBetween(asOf, deadlineDate) : undefined;
  
  const priorityBand: PriorityBand = 
    priority >= 70 ? 'critical' :
    priority >= 50 ? 'high' :
    priority >= 25 ? 'medium' : 'low';
  
  return {
    task_id: task.task_id,
    current_status: task.status,
    recommended_action: action,
    proposed_state: state,
    reason_codes: reasons,
    safe_to_apply: safeToApply,
    requires_human_reason: humanReason,
    owner_id: task.owner_id,
    created_at: task.created_at,
    last_activity_at: task.last_activity_at,
    days_since_created: daysSinceCreated,
    days_since_activity: daysSinceActivity,
    days_until_deadline: daysUntilDeadline,
    reward_pft: task.reward_pft,
    priority,
    priority_band: priorityBand,
    sort_keys: {
      priority,
      created_at: task.created_at,
      task_id: task.task_id,
    },
    validation_warnings: warnings,
  };
}

// ============================================================================
// Main Entry Point
// ============================================================================

/**
 * Generate reconciliation patches for outstanding task queue.
 */
export function generateReconciliationPatches(
  input: ReconciliationInput,
  thresholds: ReconciliationThresholds = DEFAULT_THRESHOLDS
): ReconciliationOutput {
  const asOf = input.as_of ? new Date(input.as_of) : new Date();
  const generatedAt = new Date();
  
  // Validate input
  const warnings = validateInput(input, asOf);
  
  // Generate patches
  const patches: ReconciliationPatch[] = [];
  for (const task of input.tasks) {
    const taskWarnings = warnings.get(task.task_id) ?? [];
    patches.push(generatePatch(task, asOf, thresholds, taskWarnings));
  }
  
  // Sort by priority (desc), then created_at (asc), then task_id (asc)
  patches.sort((a, b) => {
    if (a.priority !== b.priority) {
      return b.priority - a.priority;
    }
    if (a.created_at !== b.created_at) {
      return a.created_at.localeCompare(b.created_at);
    }
    return a.task_id.localeCompare(b.task_id);
  });
  
  // Calculate summary
  const byAction: Record<ReconAction, number> = {
    keep_active: 0,
    clear_cancelled: 0,
    clear_expired: 0,
    escalate_stale: 0,
    resolve_unknown_owner: 0,
    no_action: 0,
  };
  const byState: Record<ProposedState, number> = {
    archived_cancelled: 0,
    archived_expired: 0,
    archived_refused: 0,
    pending_review: 0,
    pending_reassignment: 0,
    active: 0,
    unchanged: 0,
  };
  let safeCount = 0;
  let humanCount = 0;
  
  for (const patch of patches) {
    byAction[patch.recommended_action]++;
    byState[patch.proposed_state]++;
    if (patch.safe_to_apply) safeCount++;
    else humanCount++;
  }
  
  return {
    generated_at: generatedAt.toISOString(),
    as_of: asOf.toISOString(),
    version: SCHEMA_VERSION,
    patches,
    summary: {
      total_tasks: patches.length,
      by_action: byAction,
      by_proposed_state: byState,
      safe_to_apply_count: safeCount,
      requires_human_count: humanCount,
    },
  };
}

// Re-exports
export { DEFAULT_THRESHOLDS, SCHEMA_VERSION } from './types.js';
export type * from './types.js';
