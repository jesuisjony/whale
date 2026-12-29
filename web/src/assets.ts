export type NetworkBalance = { chain: string; holdings: { symbol: string; amount: number }[] | null };

export function assetRows(networks: NetworkBalance[]) {
  const unavailable = networks.filter(network => network.holdings === null).map(network => network.chain);
  if (unavailable.length === networks.length) return null;
  const assets = networks.flatMap(({ chain, holdings }) =>
    holdings?.filter(asset => asset.amount > 0).map(asset => ({ chain, ...asset })) ?? [],
  );
  return { unavailable, assets };
}
