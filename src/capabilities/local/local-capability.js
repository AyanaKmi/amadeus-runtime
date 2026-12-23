// L2 public migration adapter for src/capabilities/local/local-capability.js.
//
// The private local host inspector is an owner/private-actor capability with
// its own authorization and OS process/file inspection surface and is not
// migrated. tool-registry.js only imports canUseLocalCapability(); this adapter
// stays fail-closed for every localCapability-gated tool definition.
export function canUseLocalCapability() {
  return false;
}
