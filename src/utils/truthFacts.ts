import type {
  IETruthFacts,
  TruthFactClaim,
  TruthFactEvidence,
} from '../types/ie';
import { resolveSpecReference, type SpecReferenceLink } from './markdown';
import { forbidden_public_patterns, known_occurrence_phrases } from '../../specs/truth_pipeline/truth_content_contract.json';

// A narrow display guard from the same authority, not semantic admission.
const forbiddenPublicPatterns = forbidden_public_patterns.map(pattern => new RegExp(pattern, 'i'));
const publicTruthTextAllowed = (text: string) =>
  !known_occurrence_phrases.some(phrase => text.toLowerCase().includes(phrase.toLowerCase()))
  && !forbiddenPublicPatterns.some(pattern => pattern.test(text));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function truthFactValueText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every(item => ['string', 'number', 'boolean'].includes(typeof item))) {
    return value.map(String).join(', ');
  }
  if (isRecord(value)) return JSON.stringify(value);
  return undefined;
}

export function truthFactReference(evidence: TruthFactEvidence): SpecReferenceLink | undefined {
  if (!isRecord(evidence) || !isRecord(evidence.locator)) return undefined;
  // Keep historical implementation evidence in artifacts, never public Truth.
  if (evidence.implementation_reference != null) return undefined;
  if (!isRecord(evidence.normative_reference)) return undefined;
  const reference = evidence.normative_reference;
  const sourceHash = typeof evidence.source_sha256 === 'string' ? evidence.source_sha256.toLowerCase() : '';
  const referenceHash = typeof reference.source_sha256 === 'string' ? reference.source_sha256.toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(sourceHash) || sourceHash !== referenceHash
    || !evidence.locator.section
    || (evidence.locator.link_section ?? evidence.locator.section) !== reference.section
    || typeof reference.standard !== 'string' || typeof reference.document_version !== 'string'
    || typeof reference.release !== 'string' || typeof reference.source_file !== 'string'
    || !publicTruthTextAllowed([reference.standard, reference.section, reference.source_file, reference.anchor || ''].join(' '))) return undefined;
  const resolved = resolveSpecReference({
    ts: reference.standard,
    version: reference.document_version,
    document_version: reference.document_version,
    release: reference.release,
    section: reference.section,
    source_file: reference.source_file,
    source_sha256: sourceHash,
  });
  if (!resolved) return undefined;
  const page = evidence.locator.link_page ?? evidence.locator.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return resolved;
  return {
    ...resolved,
    url: /^specs\/[A-Za-z0-9_.-]+\.pdf$/i.test(reference.source_file)
      ? `/${reference.source_file}#page=${page}`
      : resolved.url.replace(/#page=\d+$/, `#page=${page}`),
    page,
  };
}

export function truthFactReferences(evidence: TruthFactEvidence[] = []): Array<SpecReferenceLink & { key: string }> {
  const references = new Map<string, SpecReferenceLink & { key: string }>();
  for (const item of evidence) {
    const resolved = truthFactReference(item);
    if (!resolved || !item.normative_reference) continue;
    const source = item.normative_reference;
    // Navigation URLs identify pages, not different clauses on the same page.
    const key = JSON.stringify([
      source.source_sha256.toLowerCase(), source.standard, source.document_version,
      source.release, source.source_file, source.section, source.anchor ?? null,
      resolved.page ?? null, item.locator.line_start ?? null, item.locator.line_end ?? null,
      item.locator.table ?? null, item.locator.figure ?? null, item.locator.note ?? null,
    ]);
    if (!references.has(key)) references.set(key, { ...resolved, key });
  }
  return [...references.values()];
}

export function renderableTruthClaims(claims: unknown): TruthFactClaim[] {
  if (!Array.isArray(claims)) return [];
  return claims.filter((claim): claim is TruthFactClaim => {
    if (!isRecord(claim) || claim.disposition !== 'proven' || !Array.isArray(claim.evidence)) return false;
    const text = truthFactValueText(claim.value);
    return Boolean(text && publicTruthTextAllowed(text) && claim.evidence.length
      && claim.evidence.every(item => isRecord(item) && truthFactReference(item as unknown as TruthFactEvidence)));
  });
}

export function renderableIETruthClaims(facts?: IETruthFacts): TruthFactClaim[] {
  if (!facts || facts.truth_contract_version !== '1.1') return [];
  const claims = Object.values(facts.fact_families).flatMap(family => renderableTruthClaims(family?.claims));
  return [...new Map(claims.map(claim => [claim.claim_id, claim])).values()];
}
