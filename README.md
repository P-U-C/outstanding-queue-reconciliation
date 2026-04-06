# Outstanding Queue Reconciliation Patch Generator

**Task ID:** `bc272587-c8a8-40a3-9064-c513abff169a`

Deterministic module that accepts outstanding task records and emits a JSON reconciliation patch list with recommended state transitions, reason codes, and safe_to_apply flags.

## Install & Test

```bash
npm install
npm run build
npm test
```

## Usage

```typescript
import { generateReconciliationPatches } from './dist/reconcile.js';

const result = generateReconciliationPatches({
  tasks: [
    { task_id: "t1", status: "cancelled", created_at: "2026-03-15T10:00:00Z" },
    { task_id: "t2", status: "accepted", owner_id: "op1", created_at: "2026-04-01T09:00:00Z", last_activity_at: "2026-04-05T16:00:00Z" }
  ],
  as_of: "2026-04-06T12:00:00Z"
});

console.log(result.patches);
```

## Test Results

17 passing tests covering:
- Empty input
- Cancelled/refused task cleanup
- Stale threshold boundaries (15d accepted, 30d pending)
- Unknown owner handling
- Deterministic sorting
- Duplicate task IDs
- Idempotent repeated runs
- Expired deadline handling
- Summary statistics
- Submitted tasks

## License

MIT
