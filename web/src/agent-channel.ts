export function openAgentChannel(): BroadcastChannel | null {
  try {
    return new BroadcastChannel("whale-agents");
  } catch {
    return null;
  }
}

export function notifyAgentConnected() {
  const channel = openAgentChannel();
  if (!channel) return;
  try {
    channel.postMessage("connected");
  } catch {
    return;
  } finally {
    channel.close();
  }
}
