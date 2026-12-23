// L4 public port replacing private src/storage/lineage/evidence.js.
// No lineage DB exists in the isolated public runtime, so evidence links are no-ops.
export function linkPromptContext() {
  return null;
}

export function linkModelUsage() {
  return null;
}
