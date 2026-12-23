// L2 observation port for managed-config consumption receipts.
// No persistence and no body/credential capture in the migrated subset.
export function createConsumptionRecorder(store, logicalRequestId) {
  return {
    record() { /* optional observation only */ },
    async finish() {
      return { logicalRequestId, persistence: 'SKIPPED', failedWrites: null };
    }
  };
}
