// The coins every wallet already knew before the simulated year began: dollars, ether and bitcoin in their common wrappers.
// A fixed list of long-standing contracts (public facts; each symbol is checked on-chain by the collector), never a list of
// what did well. Every other coin's class is worked out at each moment from what was visible then (dataset.mjs).
const L = (s) => Object.freeze(Object.fromEntries(s.trim().split('\n').map((x) => x.trim().split(/\s+/)).map(([a, sym, k, d]) => [a, Object.freeze({ sym, kind: k, d: Number(d) })])));
export const ZERO = '0x0000000000000000000000000000000000000000';
export const KNOWN = Object.freeze({
  ethereum: L(`
    0x0000000000000000000000000000000000000000 ETH eth 18
    0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2 WETH eth 18
    0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0 wstETH eth 18
    0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee weETH eth 18
    0xae78736cd615f374d3085123a210448e74fc6393 rETH eth 18
    0xbe9895146f7af43049ca1c1ae358b0541ea49704 cbETH eth 18
    0x2260fac5e5542a773aa44fbcfedf7c193bc2c599 WBTC btc 8
    0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf cbBTC btc 8
    0x18084fba666a33d37592fa2633fd49a74dd93a88 tBTC btc 18
    0x8236a87084f8b84306f72007f36f2618a5634494 LBTC btc 8
    0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 USDC usd 6
    0xdac17f958d2ee523a2206206994597c13d831ec7 USDT usd 6
    0x6b175474e89094c44da98b954eedeac495271d0f DAI usd 18
    0x4c9edd5852cd905f086c759e8383e09bff1e68b3 USDe usd 18
    0xdc035d45d973e3ec169d2276ddab16f1e407384f USDS usd 18
    0x6c3ea9036406852006290770bedfcaba0e23a0e8 PYUSD usd 6
    0xf939e0a03fb07f59a73314e73794be0e57ac1b4e crvUSD usd 18
    0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f GHO usd 18
    0x853d955acef822db058eb8505911ed77f175b99e FRAX usd 18`),
  base: L(`
    0x0000000000000000000000000000000000000000 ETH eth 18
    0x4200000000000000000000000000000000000006 WETH eth 18
    0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452 wstETH eth 18
    0x04c0599ae5a44757c0af6f9ec3b93da8976c150a weETH eth 18
    0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22 cbETH eth 18
    0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf cbBTC btc 8
    0x236aa50979d5f3de3bd1eeb40e81137f22ab794b tBTC btc 18
    0xecac9c5f704e954931349da37f60e39f515c11c1 LBTC btc 8
    0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 USDC usd 6
    0xfde4c96c8593536e31f229ea8f37b2ada2699bb2 USDT usd 6
    0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca USDbC usd 6
    0x50c5725949a6f0c72e6c4a641f24049a917db0cb DAI usd 18`),
});
export const WETH = Object.freeze({ ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', base: '0x4200000000000000000000000000000000000006' });
export const USDC = Object.freeze({ ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' });
export const kindOf = (chain, a) => KNOWN[chain][a]?.kind ?? null;
// native ETH and WETH are one coin for pricing and routing
export const coinKey = (chain, a) => (a === ZERO ? WETH[chain] : a);
