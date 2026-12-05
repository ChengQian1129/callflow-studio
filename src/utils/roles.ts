import type { MessageStep, TestStep } from '../types/ie';

export interface InstanceRoleMapV1 {
  version: 1;
  nodes: Record<string, Record<string, string>>;
}

const INSTANCE_ROLE_MAP_VERSION = 1 as const;

export function baseFromRole(role?: string): string {
  if (!role) return '';
  const p = role.indexOf('$');
  return p >= 0 ? role.slice(0, p) : role;
}

export function baseRole(name?: string, roleset?: string[]): string {
  if (!name) return '';
  const pDollar = name.indexOf('$');
  if (pDollar >= 0) return name.slice(0, pDollar);
  const pHash = name.indexOf('#');
  if (pHash > 0) {
    const base = name.slice(0, pHash);
    if (roleset && roleset.length) {
      const ok = roleset.some(r => baseFromRole(r) === base);
      if (ok) return base;
    }
  }
  const paren = name.match(/^(.+)\(([^)]+)\)$/);
  if (paren) {
    const base = paren[1].trim();
    if (roleset && roleset.length) {
      const ok = roleset.some(r => baseFromRole(r) === base);
      if (ok) return base;
    }
  }
  const pHyphen = name.indexOf('-');
  if (pHyphen > 0 && roleset && roleset.length) {
    const prefix = name.slice(0, pHyphen);
    const ok = roleset.some(r => baseFromRole(r) === prefix);
    if (ok) return prefix;
  }
  return name;
}

export function normalizeStepNodes(step: TestStep): TestStep {
  if (step.type !== 'message') return step;
  const msg = step as MessageStep;
  const src = baseRole(msg.source, msg.roleset) || baseFromRole(msg.from_role) || msg.source;
  const dst = baseRole(msg.target, msg.roleset) || baseFromRole(msg.to_role) || msg.target;
  return { ...msg, source: src, target: dst };
}

function normalizeInstanceLabel(raw: string): string {
  const s = raw.trim().toLowerCase();
  return s.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'default';
}

function parseInstanceKey(alias: string, base: string): string {
  const a = (alias || '').trim();
  const b = (base || '').trim();
  if (!a || !b) return 'default';
  const hash = a.indexOf('#');
  if (hash > 0 && a.slice(0, hash) === b) {
    const rest = a.slice(hash + 1).trim();
    if (/^\d+$/.test(rest)) return `num:${String(parseInt(rest, 10))}`;
    return `tag:${normalizeInstanceLabel(rest)}`;
  }
  const paren = a.match(/^(.+)\(([^)]+)\)$/);
  if (paren && paren[1].trim() === b) {
    const rest = paren[2].trim();
    if (/^\d+$/.test(rest)) return `num:${String(parseInt(rest, 10))}`;
    return `tag:${normalizeInstanceLabel(rest)}`;
  }
  const hy = `${b}-`;
  if (a.startsWith(hy)) {
    const rest = a.slice(hy.length).trim();
    if (/^\d+$/.test(rest)) return `num:${String(parseInt(rest, 10))}`;
    if (/^[A-Za-z0-9_-]{1,16}$/.test(rest)) return `tag:${normalizeInstanceLabel(rest)}`;
  }
  return 'default';
}

function parseRoleToken(role?: string): { base: string; suffix: string } | null {
  if (!role) return null;
  const p = role.indexOf('$');
  if (p <= 0) return null;
  const base = role.slice(0, p).trim();
  const suffix = role.slice(p + 1).trim();
  if (!base || !suffix) return null;
  return { base, suffix };
}

function nextSuffix(used: Set<string>): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const c of letters) {
    if (!used.has(c)) return c;
  }
  for (let n = 1; n <= 999; n += 1) {
    for (const c of letters) {
      const cand = `${c}${n}`;
      if (!used.has(cand)) return cand;
    }
  }
  return `X${Date.now().toString(36).slice(-6)}`;
}

export function applyInstanceRoleMapToSequence(
  sequence: TestStep[],
  opts: {
    roleMap?: InstanceRoleMapV1 | null;
    getCanonicalNodesForMessageId?: (messageId: string) => { src?: string; dst?: string } | null;
  },
): { sequence: TestStep[]; roleMap: InstanceRoleMapV1; changed: boolean } {
  const baseMap: InstanceRoleMapV1 = opts.roleMap && opts.roleMap.version === 1
    ? { version: 1, nodes: JSON.parse(JSON.stringify(opts.roleMap.nodes || {})) as InstanceRoleMapV1['nodes'] }
    : { version: INSTANCE_ROLE_MAP_VERSION, nodes: {} };

  const usedSuffixesByBase: Record<string, Set<string>> = {};
  for (const [base, mapping] of Object.entries(baseMap.nodes)) {
    usedSuffixesByBase[base] = new Set(Object.values(mapping || {}));
  }

  const ensureMapping = (base: string) => {
    if (!baseMap.nodes[base]) baseMap.nodes[base] = {};
    if (!usedSuffixesByBase[base]) usedSuffixesByBase[base] = new Set();
    return baseMap.nodes[base];
  };

  const desired: Array<{
    stepId: string;
    srcBase: string;
    dstBase: string;
    srcKey: string;
    dstKey: string;
    existingFromRole?: string;
    existingToRole?: string;
  }> = [];

  for (const step of sequence) {
    if (step.type !== 'message') continue;
    const msg = step as MessageStep;
    const lookup = msg.messageId && opts.getCanonicalNodesForMessageId ? opts.getCanonicalNodesForMessageId(msg.messageId) : null;
    const srcBase = (lookup?.src || baseFromRole(msg.from_role) || baseRole(msg.source, msg.roleset) || msg.source || '').trim();
    const dstBase = (lookup?.dst || baseFromRole(msg.to_role) || baseRole(msg.target, msg.roleset) || msg.target || '').trim();
    if (!srcBase || !dstBase) continue;

    const parsedFrom = parseRoleToken(msg.from_role);
    const parsedTo = parseRoleToken(msg.to_role);
    const srcKey =
      parsedFrom && parsedFrom.base === srcBase ? `role:${normalizeInstanceLabel(parsedFrom.suffix)}` : parseInstanceKey(msg.source || '', srcBase);
    const dstKey =
      parsedTo && parsedTo.base === dstBase ? `role:${normalizeInstanceLabel(parsedTo.suffix)}` : parseInstanceKey(msg.target || '', dstBase);
    desired.push({
      stepId: msg.id,
      srcBase,
      dstBase,
      srcKey,
      dstKey,
      existingFromRole: msg.from_role,
      existingToRole: msg.to_role,
    });

    if (parsedFrom && parsedFrom.base === srcBase) {
      ensureMapping(srcBase);
      usedSuffixesByBase[srcBase].add(parsedFrom.suffix);
      baseMap.nodes[srcBase][srcKey] = parsedFrom.suffix;
    }
    if (parsedTo && parsedTo.base === dstBase) {
      ensureMapping(dstBase);
      usedSuffixesByBase[dstBase].add(parsedTo.suffix);
      baseMap.nodes[dstBase][dstKey] = parsedTo.suffix;
    }
  }

  for (const item of desired) {
    const srcMap = ensureMapping(item.srcBase);
    if (!srcMap[item.srcKey]) {
      const suffix = nextSuffix(usedSuffixesByBase[item.srcBase]);
      srcMap[item.srcKey] = suffix;
      usedSuffixesByBase[item.srcBase].add(suffix);
    }
    const dstMap = ensureMapping(item.dstBase);
    if (!dstMap[item.dstKey]) {
      const suffix = nextSuffix(usedSuffixesByBase[item.dstBase]);
      dstMap[item.dstKey] = suffix;
      usedSuffixesByBase[item.dstBase].add(suffix);
    }
  }

  const globalRoleset: string[] = [];
  for (const [base, mapping] of Object.entries(baseMap.nodes)) {
    for (const suffix of Object.values(mapping || {})) {
      const token = `${base}$${suffix}`;
      if (!globalRoleset.includes(token)) globalRoleset.push(token);
    }
  }

  let changed = false;
  const updated = sequence.map((step) => {
    if (step.type !== 'message') return step;
    const msg = step as MessageStep;
    const lookup = msg.messageId && opts.getCanonicalNodesForMessageId ? opts.getCanonicalNodesForMessageId(msg.messageId) : null;
    const srcBase = (lookup?.src || baseFromRole(msg.from_role) || baseRole(msg.source, msg.roleset) || msg.source || '').trim();
    const dstBase = (lookup?.dst || baseFromRole(msg.to_role) || baseRole(msg.target, msg.roleset) || msg.target || '').trim();
    if (!srcBase || !dstBase) return step;

    const parsedFrom = parseRoleToken(msg.from_role);
    const parsedTo = parseRoleToken(msg.to_role);
    const srcKey =
      parsedFrom && parsedFrom.base === srcBase ? `role:${normalizeInstanceLabel(parsedFrom.suffix)}` : parseInstanceKey(msg.source || '', srcBase);
    const dstKey =
      parsedTo && parsedTo.base === dstBase ? `role:${normalizeInstanceLabel(parsedTo.suffix)}` : parseInstanceKey(msg.target || '', dstBase);
    const srcSuffix = baseMap.nodes[srcBase]?.[srcKey];
    const dstSuffix = baseMap.nodes[dstBase]?.[dstKey];
    if (!srcSuffix || !dstSuffix) return step;

    const desiredFrom = `${srcBase}$${srcSuffix}`;
    const desiredTo = `${dstBase}$${dstSuffix}`;
    const nextFrom = msg.from_role && msg.from_role.startsWith(`${srcBase}$`) ? msg.from_role : desiredFrom;
    const nextTo = msg.to_role && msg.to_role.startsWith(`${dstBase}$`) ? msg.to_role : desiredTo;

    const nextRoleset = globalRoleset;
    if (
      (msg.from_role || '') !== nextFrom ||
      (msg.to_role || '') !== nextTo ||
      JSON.stringify(msg.roleset || []) !== JSON.stringify(nextRoleset)
    ) {
      changed = true;
      return { ...msg, from_role: nextFrom, to_role: nextTo, roleset: nextRoleset };
    }
    return step;
  });

  const mapChanged = JSON.stringify(opts.roleMap || null) !== JSON.stringify(baseMap);
  return { sequence: (changed ? (updated as TestStep[]) : sequence), roleMap: baseMap, changed: changed || mapChanged };
}
