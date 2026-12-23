// L2 port: corpus topic disambiguation depends on search modules outside scope.
export function decideTopic() {
  return { decision: 'abstain', reasonCode: 'topic-disambiguation-unavailable', candidates: [], resolvedTopics: [] };
}
