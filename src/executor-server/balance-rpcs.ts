export const publicBalanceRpcs: Readonly<Record<string, readonly string[]>> = {
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  bnb: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
  base: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  linea: ["https://rpc.linea.build", "https://linea.drpc.org"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
  robinhood: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org"],
  hyperevm: ["https://rpc.hyperliquid.xyz/evm", "https://hyperliquid.drpc.org"],
  monad: ["https://rpc.monad.xyz", "https://monad.drpc.org"],
};
