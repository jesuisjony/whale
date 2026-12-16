export function onboardingNetworks(chains: unknown): string[] {
  if (!Array.isArray(chains) || !chains.every(chain => typeof chain === "string" && chain.trim())) return [];
  return chains.filter(chain => chain.trim().toLowerCase() !== "blast");
}
