import remarkGfm from 'remark-gfm';
import localSpecPdfs from '../data/localSpecPdfs.json';
import specSourceDocuments from '../data/specSourceDocuments.json';

export const REMARK_PLUGINS = [remarkGfm];

const appBasePath = () => {
  const base = import.meta.env.BASE_URL || '/';
  return base.endsWith('/') ? base : base + '/';
};

type LocalSpecPdf = {
  ts: string;
  version: string;
  file: string;
  pages: Record<string, number>;
  locations?: Record<string, number>;
};

// Generated from the bundled PDFs' bookmarks by scripts/build_spec_pdf_index.py.
const LOCAL_SPEC_PDFS: LocalSpecPdf[] = localSpecPdfs.map(({ pages, locations, ...spec }) => ({
  ...spec,
  pages: Object.fromEntries(Object.entries(pages).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
  locations: Object.fromEntries(Object.entries(locations || {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
}));

const sectionPage = (spec: LocalSpecPdf, section: string | undefined) => {
  if (!section) return undefined;
  const exact = spec.locations?.[section] ?? spec.pages[section];
  if (exact) return exact;
  const locatorPages = Object.entries(spec.locations || {})
    .filter(([locator]) => locator.startsWith(section))
    .map(([, page]) => page);
  const uniqueLocatorPages = [...new Set(locatorPages)];
  if (uniqueLocatorPages.length === 1) return uniqueLocatorPages[0];
  const clause = section.split('#')[0];
  if (clause !== section) {
    const clausePage = spec.locations?.[clause] ?? spec.pages[clause];
    if (clausePage) return clausePage;
  }
  if (!/^\d+(?:\.\d+)+(?:[A-Za-z])?$/.test(clause)) return undefined;
  const parts = clause.split('.');
  while (parts.length > 1) {
    parts.pop();
    const parentPage = spec.pages[parts.join('.')];
    if (parentPage) return parentPage;
  }
  return undefined;
};

const findLocalSpec = (ts: string | undefined, version: string | undefined) => {
  if (!ts) return undefined;
  const matches = LOCAL_SPEC_PDFS.filter(spec => spec.ts === ts
    && (!version || spec.version === version));
  const isRfc = /^RFC\s*\d+$/i.test(ts);
  return version || (isRfc && matches.length === 1) ? matches[0] : undefined;
};

export type SpecReferenceLink = { url: string; label: string; page?: number; ts?: string; version?: string };

export const buildSpecViewerUrl = (params: Record<string, string | undefined>): string => {
  const ts = params.ts?.replace(/^TS\s*/i, '').trim();
  const version = params.version?.replace(/^V/i, '').trim();
  const sectionReference = params.section?.trim();
  const section = sectionReference?.split('#')[0];
  const localSpec = params.forceViewer === '1' ? undefined : findLocalSpec(ts, version);
  const page = localSpec ? sectionPage(localSpec, sectionReference) : undefined;
  if (localSpec && (!section || page)) {
    const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
    const abs = new URL(appBasePath() + 'specs/' + localSpec.file, origin);
    if (page) abs.hash = `page=${page}`;
    return abs.pathname + abs.hash;
  }

  const search = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v) search.set(k, v); });
  search.set('embed', '1');
  const q = search.toString();
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const abs = new URL(appBasePath() + 'spec_viewer.html', origin);
  const base = abs.pathname + abs.search + abs.hash;
  return q ? `${base}?${q}` : base;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
};

const pickString = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

const referenceVersion = (rec: Record<string, unknown>, viewerParams?: Record<string, unknown>) => {
  const source = pickString(rec.source_file);
  const sourceInfo = source ? (specSourceDocuments as Record<string, { ts: string; version: string; sha256: string }>)[source] : undefined;
  const ts = pickString(viewerParams?.ts ?? rec.ts)?.replace(/^TS\s*/i, '').trim();
  const sourceMatches = sourceInfo && sourceInfo.ts === ts
    && (!rec.source_sha256 || rec.source_sha256 === sourceInfo.sha256);
  if (pickString(viewerParams?.version_kind ?? rec.version_kind) === 'openapi_info') {
    if (sourceMatches) return sourceInfo.version;
    const archivedDocumentVersion = pickString(viewerParams?.document_version ?? rec.document_version);
    if (pickString(viewerParams?.source_archive ?? rec.source_archive) && archivedDocumentVersion) {
      return archivedDocumentVersion;
    }
    return undefined;
  }
  const explicit = pickString(viewerParams?.document_version ?? rec.document_version);
  if (explicit) return explicit;
  if (sourceMatches) return sourceInfo.version;
  // RFC publication identifiers are not a separate document version.
  if (/^RFC\s*\d+$/i.test(ts || '')) return undefined;
  const version = pickString(viewerParams?.version ?? rec.version);
  if (pickString(viewerParams?.version_kind ?? rec.version_kind) === 'openapi_info') return undefined;
  return version;
};

const hasUnboundOpenApiVersion = (rec: Record<string, unknown>, viewerParams?: Record<string, unknown>) => {
  if (pickString(viewerParams?.version_kind ?? rec.version_kind) !== 'openapi_info') return false;
  const source = pickString(rec.source_file);
  const sourceInfo = source
    ? (specSourceDocuments as Record<string, { ts: string; version: string; sha256: string }>)[source]
    : undefined;
  const ts = pickString(viewerParams?.ts ?? rec.ts)?.replace(/^TS\s*/i, '').trim();
  return !(sourceInfo && sourceInfo.ts === ts
    && (!rec.source_sha256 || rec.source_sha256 === sourceInfo.sha256));
};

const normalizeTs = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  if (/^\d+\.\d+$/.test(value)) return `TS ${value}`;
  return value;
};

export const resolveSpecReference = (ref: unknown): SpecReferenceLink | undefined => {
  const rec = asRecord(ref);
  if (!rec) return undefined;
  const viewerParams = asRecord(rec.viewer_params);
  const ts = normalizeTs(pickString(viewerParams?.ts ?? rec.ts));
  if (!ts) return undefined;
  const section = pickString(viewerParams?.section ?? rec.section ?? rec.clause);
  const chapter = section?.split('#', 1)[0];
  const version = referenceVersion(rec, viewerParams);
  const url = buildSpecViewerUrlFromRef(ref);
  const explicitPage = url.match(/\.pdf#page=(\d+)(?:&|$)/i)?.[1];
  const localSpec = hasUnboundOpenApiVersion(rec, viewerParams) ? undefined : findLocalSpec(
    ts.replace(/^TS\s*/i, ''), version?.replace(/^V/i, ''),
  );
  const page = explicitPage ? Number(explicitPage) : localSpec ? sectionPage(localSpec, section) : undefined;
  if (!url) return undefined;
  return {
    url,
    label: `${ts}${chapter ? (/^(?:\d|Annex\s+[A-Z]\b)/i.test(chapter) ? ` §${chapter}` : ` · API ${chapter}`) : ''}${version ? ` V${version.replace(/^V/i, '')}` : ''}`,
    page,
    ts,
    version: version?.replace(/^V/i, ''),
  };
};

export const resolveIeSpecReferences = (
  description: string | undefined,
  messageReference?: SpecReferenceLink,
): SpecReferenceLink[] => {
  if (!description) return [];
  const references = new Map<string, SpecReferenceLink>();
  const addReference = (ts: string | undefined, section: string, version?: string) => {
    const normalizedTs = ts?.replace(/^TS\s*/i, '').trim();
    const sameDocument = !normalizedTs || normalizedTs.toUpperCase()
      === messageReference?.ts?.replace(/^TS\s*/i, '').trim().toUpperCase();
    const targetVersion = version || (sameDocument ? messageReference?.version : undefined);
    const referenceParams = {
      ts: ts || messageReference?.ts,
      section,
      version: targetVersion,
    };
    let reference = resolveSpecReference(referenceParams);
    if (!reference?.page && section.includes(',')) {
      const parts = section.split(',').map(part => part.trim());
      const preferredSection = parts.find(part => !/^\d+(?:\.\d+)+[A-Za-z]?$/.test(part));
      if (preferredSection && targetVersion) {
        const preferredReference = resolveSpecReference({ ...referenceParams, section: preferredSection });
        if (preferredReference?.page) reference = preferredReference;
      }
      const fallbackSection = parts.find(part => /^\d+(?:\.\d+)+[A-Za-z]?$/.test(part));
      if (!reference?.page && fallbackSection) {
        reference = resolveSpecReference({ ...referenceParams, section: fallbackSection });
      }
    }
    if (!reference || reference.url === messageReference?.url) return;
    references.set(reference.url, reference);
  };

  for (const match of description.matchAll(/\b(TS\s*\d+\.\d+)\s*(?:V([0-9.]+)\s*)?(?:§|section\s+)(\d+(?:\.\d+)+)(?:\s*[,;]\s*([A-Za-z][A-Za-z0-9_]*))?(?:\s+V([0-9.]+))?/gi)) {
    addReference(match[1], match[4] ? `${match[4]},${match[3]}` : match[3], match[2] || match[5]);
  }
  for (const match of description.matchAll(/\bRFC\s*(\d+)\s*(?:§|section\s+)(\d+(?:\.\d+)*)/gi)) {
    addReference(`RFC ${match[1]}`, match[2]);
  }

  const originHasSection = [...description.matchAll(/(?:^|\n)\s*Origin\s*:\s*([^\n]*)/gi)]
    .some(match => /(?:§\s*|(?:section|clause)\s+)\d+(?:\.\d+)+/i.test(match[1]));
  for (const match of description.matchAll(/(?:^|\n)\s*(Origin|Why)\s*:\s*([^\n]*)/gi)) {
    const source = match[1].toLowerCase();
    const value = match[2];
    const documentMatches = [...value.matchAll(/\b(TS\s*\d+\.\d+|RFC\s*\d+)\b/gi)];
    for (const [index, document] of documentMatches.entries()) {
      const end = documentMatches[index + 1]?.index ?? value.length;
      const clause = value.slice(document.index! + document[0].length, end).split(';', 1)[0];
      const version = clause.match(/\bV(\d+(?:\.\d+){2,})\b/i)?.[1];
      const namedLocators = [...clause.matchAll(/`([^`]+)`/g)].map(locator => locator[1].trim());
      namedLocators.forEach(locator => addReference(document[1], locator, version));
    }
    if (source === 'why' && !originHasSection
      && !/\b(?:TS\s*\d+\.\d+|RFC\s*\d+)\b/i.test(value)
      && /\b(?:3GPP\s+)?\d+\.\d+\b/i.test(value)) continue;
    const documents = new Set([...value.matchAll(/\b(?:TS\s*\d+\.\d+|RFC\s*\d+)\b/gi)]
      .map(document => document[0].replace(/\s/g, '').toUpperCase()));
    // Explicit references above already handle mixed-document lists. A trailing
    // shorthand clause must not be attributed to the first document in the list.
    if (documents.size > 1) continue;
    const chapterText = value.replace(/\b(?:TS\s*\d+\.\d+|RFC\s*\d+)(?:\s+V[\d.]+)?/gi, '')
      .replace(/\bV\d+(?:\.\d+)+\b/gi, '');
    const section = chapterText.match(/(?:§\s*|(?:section|clause)\s+)?(\d+(?:\.\d+)+)[\s).,;；]*$/i)?.[1];
    if (!section) continue;
    const ts = value.match(/\bTS\s*(\d+\.\d+)\b/i)?.[1] || value.match(/\bRFC\s*\d+\b/i)?.[0];
    const version = value.match(/\bV(\d+(?:\.\d+){2,})\b/i)?.[1];
    addReference(ts, section, version);
  }

  return [...references.values()];
};

export const buildSpecViewerUrlFromRef = (ref: unknown): string => {
  const rec = asRecord(ref);
  if (!rec) return '';

  const jumpUrl = pickString(rec.jump_url);
  if (jumpUrl) return jumpUrl;

  const viewerParams = asRecord(rec.viewer_params);
  const ts = normalizeTs(pickString(viewerParams?.ts ?? rec.ts));
  const section = pickString(viewerParams?.section ?? rec.section ?? rec.clause);
  const version = referenceVersion(rec, viewerParams);
  const docBlockId = pickString(viewerParams?.doc_block_id ?? rec.doc_block_id);
  if (!ts) return '';
  if (hasUnboundOpenApiVersion(rec, viewerParams)) {
    return buildSpecViewerUrl({ ts, section, version, doc_block_id: docBlockId, forceViewer: '1' });
  }
  return buildSpecViewerUrl({
    ts,
    section,
    version,
    doc_block_id: docBlockId,
  });
};

export const linkifySpec = (text: string | undefined): string => {
  if (!text) return '';
  // Existing links and code already have their own meaning; only link plain prose.
  const protectedMarkdown: string[] = [];
  let s = String(text).replace(/```[\s\S]*?```|`[^`\n]*`|!?\[[^\]\n]*\]\([^\s)]*(?:\s+["'][^"']*["'])?\)/g, value => {
    const index = protectedMarkdown.push(value) - 1;
    return `\u0000SPEC_REF_${index}\u0000`;
  });
  const sectionPattern = '(?:[\\s\\u00a7:\\uFF1A\\-\\u6402\\u63A5]|clause|section)+';
  const tsRegex = new RegExp(`(TS\\s*\\d+\\.\\d+)(?:${sectionPattern}([0-9.]+))?\\s*(V[0-9.]+)?`, 'gi');
  s = s.replace(tsRegex, (...args) => {
    const ts = args[1];
    let sec = args[2];
    const ver = args[3];
    let suffix = '';
    if (sec && sec.endsWith('.')) { sec = sec.slice(0, -1); suffix = '.'; }
    const u = buildSpecViewerUrl({ ts, version: ver || undefined, section: sec || undefined });
    const label = `${ts}${sec ? ` §${sec}` : ''}${ver ? ` ${ver}` : ''}`;
    return `[${label}](${u})${suffix}`;
  });
  s = s.replace(new RegExp(`(RFC\\s*\\d+)(?:${sectionPattern}([0-9.]+))?`, 'gi'), (...args) => {
    const rid = args[1];
    let sec = args[2];
    let suffix = '';
    if (sec && sec.endsWith('.')) { sec = sec.slice(0, -1); suffix = '.'; }
    const u = buildSpecViewerUrl({ ts: rid, section: sec || undefined });
    const label = `${rid}${sec ? ` §${sec}` : ''}`;
    return `[${label}](${u})${suffix}`;
  });
  return s.replace(/\u0000SPEC_REF_(\d+)\u0000/g, (_match, index) => protectedMarkdown[Number(index)]);
};
