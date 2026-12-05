import type { IETruthFacts, MessageTruthFacts } from '../types/ie';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function parseIETruthFacts(value: unknown): IETruthFacts | undefined {
  if (!isRecord(value) || value.truth_contract_version !== '1.1'
    || !isRecord(value.occurrence) || !isRecord(value.fact_families)) return undefined;
  return value as unknown as IETruthFacts;
}

export function parseMessageTruthFacts(value: unknown): MessageTruthFacts | undefined {
  if (!isRecord(value) || value.truth_contract_version !== '1.1'
    || typeof value.message_id !== 'string' || !Array.isArray(value.claims)) return undefined;
  return value as unknown as MessageTruthFacts;
}
