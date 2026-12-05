export const FALLBACK_TELECOM_TICKERS = [
  'Rebalancing sleepy gNodeBs...',
  'Negotiating with a moody PCRF...',
];

export const FALLBACK_QUIRKY_TICKERS = [
  'Handing rubber ducks a fresh set of questions...',
  'Convincing cosmic hamsters to keep thinking...',
];

export const shuffleTickerEntries = <T,>(source: readonly T[]): T[] => {
  const items = [...source];
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
};

export const normalizeTickerSource = (items: string[], fallback: string[]) => (items.length ? items : fallback);

