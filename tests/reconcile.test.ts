/**
 * Outstanding Queue Reconciliation Patch Generator — Unit Tests
 * 
 * At least 8 tests covering:
 * - Empty input
 * - Cancelled-task cleanup
 * - Stale-threshold boundaries  
 * - Unknown-owner handling
 * - Deterministic sorting
 * - Duplicate task IDs
 * - Idempotent repeated runs
 * - Expired deadline handling
 */

import { describe, it, expect } from 'vitest';
import { generateReconciliationPatches, DEFAULT_THRESHOLDS } from '../src/reconcile.js';
import type { ReconciliationInput } from '../src/types.js';

// ============================================================================
// Fixtures
// ============================================================================

const NOW = '2026-04-06T12:00:00Z';
const RECENT = '2026-04-01T12:00:00Z';          // 5 days ago
const OLD = '2026-03-01T12:00:00Z';             // 36 days ago
const VERY_OLD = '2026-02-01T12:00:00Z';        // 64 days ago
const FUTURE_DEADLINE = '2026-04-15T12:00:00Z'; // 9 days from now
const PAST_DEADLINE = '2026-04-01T12:00:00Z';   // 5 days ago

// ============================================================================
// Test 1: Empty Input
// ============================================================================

describe('Empty Input', () => {
  it('returns empty patches for empty input', () => {
    const input: ReconciliationInput = {
      tasks: [],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches).toHaveLength(0);
    expect(result.summary.total_tasks).toBe(0);
    expect(result.version).toBe('1.0.0');
  });
});

// ============================================================================
// Test 2: Cancelled Task Cleanup
// ============================================================================

describe('Cancelled Task Cleanup', () => {
  it('recommends clear_cancelled for cancelled tasks', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'cancelled_001',
          status: 'cancelled',
          owner_id: 'op1',
          created_at: OLD,
          cancelled_at: RECENT,
          cancellation_reason: 'User requested',
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('clear_cancelled');
    expect(result.patches[0].proposed_state).toBe('archived_cancelled');
    expect(result.patches[0].reason_codes).toContain('CANCELLED_EXPLICIT');
    expect(result.patches[0].safe_to_apply).toBe(true);
  });

  it('recommends clear_cancelled for refused tasks', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'refused_001',
          status: 'refused',
          owner_id: 'op1',
          created_at: OLD,
          refusal_reason: 'Out of scope',
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('clear_cancelled');
    expect(result.patches[0].proposed_state).toBe('archived_refused');
    expect(result.patches[0].reason_codes).toContain('REFUSED_EXPLICIT');
  });
});

// ============================================================================
// Test 3: Stale Threshold Boundaries
// ============================================================================

describe('Stale Threshold Boundaries', () => {
  it('keeps fresh accepted tasks active', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'fresh_001',
          status: 'accepted',
          owner_id: 'op1',
          created_at: RECENT,
          accepted_at: RECENT,
          last_activity_at: RECENT,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('keep_active');
    expect(result.patches[0].proposed_state).toBe('active');
    expect(result.patches[0].reason_codes).toContain('FRESH_ACTIVE');
  });

  it('escalates stale accepted tasks (>15 days)', () => {
    // 20 days ago
    const staleDate = '2026-03-17T12:00:00Z';
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'stale_001',
          status: 'accepted',
          owner_id: 'op1',
          created_at: OLD,
          accepted_at: staleDate,
          last_activity_at: staleDate,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('escalate_stale');
    expect(result.patches[0].proposed_state).toBe('pending_review');
    expect(result.patches[0].reason_codes).toContain('STALE_ACCEPTED');
    expect(result.patches[0].safe_to_apply).toBe(false);
  });

  it('escalates stale pending tasks (>30 days)', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'stale_pending_001',
          status: 'pending',
          created_at: OLD,  // 36 days ago
          deadline: FUTURE_DEADLINE,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('escalate_stale');
    expect(result.patches[0].reason_codes).toContain('STALE_PENDING');
  });
});

// ============================================================================
// Test 4: Unknown Owner Handling
// ============================================================================

describe('Unknown Owner Handling', () => {
  it('flags accepted tasks with no owner', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'no_owner_001',
          status: 'accepted',
          created_at: RECENT,
          // owner_id is missing
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('resolve_unknown_owner');
    expect(result.patches[0].proposed_state).toBe('pending_reassignment');
    expect(result.patches[0].reason_codes).toContain('UNKNOWN_OWNER');
    expect(result.patches[0].safe_to_apply).toBe(false);
  });

  it('flags submitted tasks with no owner with high priority', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'no_owner_submitted',
          status: 'submitted',
          created_at: RECENT,
          // owner_id is missing
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('resolve_unknown_owner');
    expect(result.patches[0].priority).toBeGreaterThanOrEqual(90);
    expect(result.patches[0].requires_human_reason).toContain('no owner');
  });
});

// ============================================================================
// Test 5: Deterministic Sorting
// ============================================================================

describe('Deterministic Sorting', () => {
  it('produces identical output for same input', () => {
    const input: ReconciliationInput = {
      tasks: [
        { task_id: 'c', status: 'pending', created_at: RECENT },
        { task_id: 'a', status: 'cancelled', created_at: OLD },
        { task_id: 'b', status: 'accepted', owner_id: 'op1', created_at: RECENT, last_activity_at: RECENT },
      ],
      as_of: NOW,
    };
    
    const result1 = generateReconciliationPatches(input);
    const result2 = generateReconciliationPatches(input);
    
    expect(result1.patches.map(p => p.task_id))
      .toEqual(result2.patches.map(p => p.task_id));
  });

  it('sorts by priority desc, then created_at asc, then task_id asc', () => {
    const input: ReconciliationInput = {
      tasks: [
        { task_id: 'low_z', status: 'pending', created_at: RECENT },
        { task_id: 'high_a', status: 'cancelled', created_at: OLD },
        { task_id: 'high_b', status: 'cancelled', created_at: OLD },
        { task_id: 'low_a', status: 'pending', created_at: RECENT },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    // Cancelled tasks have higher priority
    expect(result.patches[0].task_id).toBe('high_a');
    expect(result.patches[1].task_id).toBe('high_b');
    // Then pending tasks alphabetically
    expect(result.patches[2].task_id).toBe('low_a');
    expect(result.patches[3].task_id).toBe('low_z');
  });
});

// ============================================================================
// Test 6: Duplicate Task IDs
// ============================================================================

describe('Duplicate Task IDs', () => {
  it('flags duplicate task IDs with warnings', () => {
    const input: ReconciliationInput = {
      tasks: [
        { task_id: 'dupe_001', status: 'pending', created_at: RECENT },
        { task_id: 'dupe_001', status: 'accepted', owner_id: 'op1', created_at: RECENT, last_activity_at: RECENT },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    // Both should be processed but second should have warning
    expect(result.patches).toHaveLength(2);
    expect(result.patches.some(p => p.validation_warnings.length > 0)).toBe(true);
  });
});

// ============================================================================
// Test 7: Idempotent Repeated Runs
// ============================================================================

describe('Idempotent Repeated Runs', () => {
  it('produces same output when run multiple times', () => {
    const input: ReconciliationInput = {
      tasks: [
        { task_id: 't1', status: 'cancelled', created_at: OLD },
        { task_id: 't2', status: 'accepted', owner_id: 'op1', created_at: RECENT, last_activity_at: RECENT },
        { task_id: 't3', status: 'pending', created_at: RECENT },
      ],
      as_of: NOW,
    };
    
    const run1 = generateReconciliationPatches(input);
    const run2 = generateReconciliationPatches(input);
    const run3 = generateReconciliationPatches(input);
    
    // Compare patch order and actions
    expect(run1.patches.map(p => `${p.task_id}:${p.recommended_action}`))
      .toEqual(run2.patches.map(p => `${p.task_id}:${p.recommended_action}`));
    expect(run2.patches.map(p => `${p.task_id}:${p.recommended_action}`))
      .toEqual(run3.patches.map(p => `${p.task_id}:${p.recommended_action}`));
  });
});

// ============================================================================
// Test 8: Expired Deadline Handling
// ============================================================================

describe('Expired Deadline Handling', () => {
  it('clears tasks with passed deadline', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'expired_001',
          status: 'accepted',
          owner_id: 'op1',
          created_at: OLD,
          deadline: PAST_DEADLINE,  // 5 days ago
          last_activity_at: OLD,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('clear_expired');
    expect(result.patches[0].proposed_state).toBe('archived_expired');
    expect(result.patches[0].reason_codes).toContain('EXPIRED_DEADLINE');
    expect(result.patches[0].safe_to_apply).toBe(true);
  });

  it('handles already-expired status', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'expired_status',
          status: 'expired',
          created_at: OLD,
          deadline: PAST_DEADLINE,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('clear_expired');
    expect(result.patches[0].proposed_state).toBe('archived_expired');
  });

  it('expires old pending tasks with no deadline', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'no_deadline_old',
          status: 'pending',
          created_at: VERY_OLD,  // 64 days ago, no deadline
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('clear_expired');
    expect(result.patches[0].reason_codes).toContain('EXPIRED_NO_DEADLINE');
  });
});

// ============================================================================
// Test 9: Summary Statistics
// ============================================================================

describe('Summary Statistics', () => {
  it('correctly aggregates summary counts', () => {
    const input: ReconciliationInput = {
      tasks: [
        { task_id: 't1', status: 'cancelled', created_at: OLD },
        { task_id: 't2', status: 'cancelled', created_at: OLD },
        { task_id: 't3', status: 'accepted', owner_id: 'op1', created_at: RECENT, last_activity_at: RECENT },
        { task_id: 't4', status: 'pending', created_at: RECENT },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.summary.total_tasks).toBe(4);
    expect(result.summary.by_action.clear_cancelled).toBe(2);
    expect(result.summary.by_action.keep_active).toBe(1);
    expect(result.summary.by_action.no_action).toBe(1);
  });
});

// ============================================================================
// Test 10: Submitted Tasks
// ============================================================================

describe('Submitted Tasks', () => {
  it('keeps submitted tasks active', () => {
    const input: ReconciliationInput = {
      tasks: [
        {
          task_id: 'submitted_001',
          status: 'submitted',
          owner_id: 'op1',
          created_at: OLD,
          last_activity_at: RECENT,
        },
      ],
      as_of: NOW,
    };
    
    const result = generateReconciliationPatches(input);
    
    expect(result.patches[0].recommended_action).toBe('keep_active');
    expect(result.patches[0].proposed_state).toBe('active');
    expect(result.patches[0].reason_codes).toContain('SUBMITTED_AWAITING');
  });
});
