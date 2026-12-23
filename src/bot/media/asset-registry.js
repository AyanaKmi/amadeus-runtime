// L4 public port: visual-history depends on the asset registry only for media
// tools outside the core text loop. Offline validation never publishes assets.
export function getAssetRegistry() {
  return null;
}

export function trustedAssetSessionContext() {
  return null;
}
