import { createContext, type RefObject } from 'react';

/** Optional presentation for an exact, already admitted Preview revision. */
export interface TruthReadingLayout {
  lead: string[];
  sections: { title: string; claims: string[] }[];
}

export const TruthReadingContext = createContext<{
  layouts: Record<string, TruthReadingLayout>;
  messageId: string;
  rootOccurrence: string;
  messageButton: RefObject<HTMLButtonElement>;
} | null>(null);

export function coversClaims(layout: TruthReadingLayout, ids: string[]) {
  const ordered = [...layout.lead, ...layout.sections.flatMap(section => section.claims)];
  const available = new Set(ids);
  return layout.lead.length > 0 && ordered.length === ids.length
    && new Set(ordered).size === ordered.length && ordered.every(id => available.has(id))
    && layout.sections.every(section => section.title.trim() && section.claims.length);
}
