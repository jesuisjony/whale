import type { LocalSend, LocalSendOutcome } from "./local-sends.js";

export type LocalSignerSession = {
  send: (command: LocalSend) => Promise<LocalSendOutcome>;
  queueUrl: string;
  lastPoll?: () => number | null;
  close(): Promise<void>;
};

export async function openLocalSignerSession(env: NodeJS.ProcessEnv): Promise<LocalSignerSession | null> {
  if (!env.WHALE_SIGNER_KEYSTORE?.trim()) return null;
  const { whaleSignerSetup } = await import("./whale-signer.js");
  let setup: ReturnType<typeof whaleSignerSetup>;
  try {
    setup = whaleSignerSetup(env);
  } catch (error) {
    throw new Error(`whale-signer is not usable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!setup) return null;
  const { startSignerQueue } = await import("./signer-queue.js");
  const { localSender } = await import("./local-sends.js");
  const { port } = setup;
  let lastPoll: number | null = null;
  const queue = await startSignerQueue({
    token: setup.token, port, answerTimeoutMs: setup.answerTimeoutMs,
    onPoll: () => { lastPoll = Date.now(); },
  }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(`127.0.0.1:${port} is in use, most likely by the Whale MCP server, which holds the whale-signer port. Send through its tools, or stop it and run this again`);
    throw new Error(`cannot listen for whale-signer on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`);
  });
  try {
    return { send: localSender(env, queue, setup), queueUrl: queue.url, lastPoll: () => lastPoll, close: () => queue.close() };
  } catch (error) {
    await queue.close();
    const { commandErrorText } = await import("./command-callers.js");
    throw new Error(`config is not usable: ${commandErrorText(env, error)}`);
  }
}

export function serveHint(queueUrl: string): string {
  return `whale: live sends go to whale-signer. run: whale-signer serve --gateway ${queueUrl} --keystore <keystore> --policy <policy> --ledger <ledger>\n`;
}
