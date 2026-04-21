// ════════════════════════════════════════════════════════════════
//  dualWriteSnapshotRepo — now a thin pass-through to snapshotRepo.
//
//  Historically this fanned writes out to both MySQL and Postgres
//  during the Phase-2 migration. MySQL has been removed from runtime,
//  so dual-write is a no-op — we keep this module only as a stable
//  import point for callers (LiveQuoteService).
// ════════════════════════════════════════════════════════════════

import {
  upsertSnapshot,
  upsertSnapshotBatch,
  type UpsertSnapshotInput,
} from './snapshotRepo';

export async function writeSnapshot(input: UpsertSnapshotInput): Promise<void> {
  await upsertSnapshot(input);
}

export async function writeSnapshotBatch(inputs: UpsertSnapshotInput[]): Promise<number> {
  if (inputs.length === 0) return 0;
  return upsertSnapshotBatch(inputs);
}

export function dualWriteEnabled(): boolean {
  return false;
}
