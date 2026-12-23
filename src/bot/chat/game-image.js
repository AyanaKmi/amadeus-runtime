// L4 minimal port for the out-of-scope game-image helper module.
// The migrated runAgent preserves its original import surface; when vision.game
// is enabled this port returns null instead of invoking vision/network code.
export function selectGameImageRequest() {
  return null;
}

export function gameImageFieldReply() {
  return null;
}

export function gameImageCorpusTopic() {
  return null;
}
