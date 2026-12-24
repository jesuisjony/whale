const logos: Record<string, string> = {
  ethereum: "ethereum.png", solana: "solana.png", bnb: "binance.png",
  robinhood: "robinhood-chain.webp",
};

const names: Record<string, string> = { bnb: "BNB Chain", hyperevm: "HyperEVM" };

export function Network({ chain, label = names[chain] ?? chain }: { chain: string; label?: string }) {
  return <span className="network-label">
    <img src={`/assets/c-${logos[chain] ?? chain + ".webp"}`} width="22" height="22" alt="" />
    {label}
  </span>;
}
