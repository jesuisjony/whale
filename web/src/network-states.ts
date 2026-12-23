export function networkStates(hosted: string[], allowed: string[]) {
  return hosted.map((chain) => ({
    chain,
    status: allowed.includes(chain) ? "Allowed" : "Not enabled",
  }));
}
