import { IEContainer, IELeaf, IENode } from '../types/ie';

export const normalizePathKey = (segments: string[] = []): string =>
  segments
    .map((segment) => (segment ?? '').trim())
    .filter(Boolean)
    .join('>');

const normalizeIdSegment = (value?: string | null) => (value ?? '').trim();

export const buildIEPathKey = (labels: string[] = [], idSegments?: (string | undefined | null)[]): string => {
  const labelKey = normalizePathKey(labels);
  const ids = (idSegments || []).map(normalizeIdSegment).filter(Boolean);
  if (!ids.length) {
    return labelKey;
  }
  const idKey = ids.join('>');
  return labelKey ? `${labelKey}::${idKey}` : `::${idKey}`;
};

export const formatIEValue = (value?: string | number | boolean): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
};

export const collectMatchesForPath = (
  nodes: IENode[] = [],
  targetKey: string,
  prefix: string[] = [],
  idPrefix: string[] = [],
): { path: string[]; value?: string | number | boolean; nodeId?: string; pathKey: string; pathIds: string[] }[] => {
  const hits: { path: string[]; value?: string | number | boolean; nodeId?: string; pathKey: string; pathIds: string[] }[] =
    [];
  nodes.forEach((node, idx) => {
    const currentPath = [...prefix, node.label];
    const currentIdSegment = node.id || `${node.label || 'node'}-${idx}`;
    const currentIdPath = [...idPrefix, currentIdSegment];
    if (node.type === 'leaf') {
      const labelKey = normalizePathKey(currentPath);
      const fullKey = buildIEPathKey(currentPath, currentIdPath);
      if (!targetKey || targetKey === fullKey || targetKey === labelKey) {
        hits.push({
          path: currentPath,
          value: node.displayValue ?? node.value,
          nodeId: node.id,
          pathKey: fullKey,
          pathIds: currentIdPath,
        });
      }
      return;
    }
    hits.push(...collectMatchesForPath(node.children, targetKey, currentPath, currentIdPath));
  });
  return hits;
};

export type IETraceMatch = ReturnType<typeof collectMatchesForPath>[number] & {
  matchKind: 'node' | 'path';
};

export const normalizeIETracePath = (segments: string[] = []): string =>
  normalizePathKey(segments).toLowerCase();

export const collectIETraceMatches = (
  nodes: IENode[] = [],
  targetPath: string[] = [],
  targetPathIds: (string | undefined | null)[] = [],
  targetKey?: string,
): IETraceMatch[] => {
  const candidates = collectMatchesForPath(nodes, '');
  const identityKey = targetKey || buildIEPathKey(targetPath, targetPathIds);
  const normalizedIdentityKey = identityKey.toLowerCase();
  const identityMatches = targetPathIds.length && normalizedIdentityKey
    ? candidates.filter(match => match.pathKey.toLowerCase() === normalizedIdentityKey)
    : [];

  if (identityMatches.length) {
    return identityMatches.map(match => ({ ...match, matchKind: 'node' }));
  }

  const normalizedTargetPath = normalizeIETracePath(targetPath);
  if (!normalizedTargetPath) return [];
  return candidates
    .filter(match => normalizeIETracePath(match.path) === normalizedTargetPath)
    .map(match => ({ ...match, matchKind: 'path' }));
};

export interface IEOverrideEntry {
  key?: string;
  value?: string | number | boolean;
  path?: string[];
  iePath?: string[];
  ie_path?: string[];
  nodeId?: string;
  node_id?: string;
}

export interface IEOverrideLookup {
  byLabel: Record<string, string>;
  byPath: Record<string, string>;
  byNodeId: Record<string, string>;
}

const ensureString = (input: string | number | boolean | undefined | null): string | undefined => {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') return input;
  if (typeof input === 'boolean') return input ? 'true' : 'false';
  return String(input);
};

export const buildIEOverrideLookup = (entries?: IEOverrideEntry[] | null): IEOverrideLookup | null => {
  if (!entries || !entries.length) {
    return null;
  }
  const lookup: IEOverrideLookup = {
    byLabel: {},
    byPath: {},
    byNodeId: {},
  };
  entries.forEach((entry) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const value = ensureString(entry.value);
    if (value === undefined) {
      return;
    }
    const label = entry.key ? String(entry.key) : undefined;
    const nodeId = entry.nodeId || entry.node_id;
    const rawPath = entry.path || entry.iePath || entry.ie_path;
    const hasSpecificTarget = Boolean((Array.isArray(rawPath) && rawPath.length) || nodeId);
    if (nodeId) {
      lookup.byNodeId[String(nodeId)] = value;
    }
    if (Array.isArray(rawPath) && rawPath.length) {
      const key = normalizePathKey(rawPath as string[]);
      if (key) {
        lookup.byPath[key] = value;
      }
    }
    if (label && !hasSpecificTarget) {
      lookup.byLabel[label] = value;
    }
  });
  if (
    !Object.keys(lookup.byLabel).length &&
    !Object.keys(lookup.byPath).length &&
    !Object.keys(lookup.byNodeId).length
  ) {
    return null;
  }
  return lookup;
};

export const buildLookupFromLabelMap = (map?: Record<string, string>): IEOverrideLookup | null => {
  if (!map) return null;
  const normalizedEntries = Object.entries(map).reduce<Record<string, string>>((acc, [key, value]) => {
    if (key) {
      acc[key] = value ?? '';
    }
    return acc;
  }, {});
  if (!Object.keys(normalizedEntries).length) {
    return null;
  }
  return {
    byLabel: normalizedEntries,
    byNodeId: {},
    byPath: {},
  };
};

const resolveOverrideValue = (leaf: IELeaf, pathKey: string, lookup: IEOverrideLookup): string | undefined => {
  if (!lookup) return undefined;
  if (leaf.id && lookup.byNodeId[leaf.id]) {
    return lookup.byNodeId[leaf.id];
  }
  if (pathKey && lookup.byPath[pathKey]) {
    return lookup.byPath[pathKey];
  }
  if (leaf.label && lookup.byLabel[leaf.label]) {
    return lookup.byLabel[leaf.label];
  }
  return undefined;
};

export const applyOverridesToNodes = (
  nodes: IENode[] = [],
  lookup: IEOverrideLookup | null,
  prefix: string[] = [],
  valueSource?: Exclude<IELeaf['valueSource'], undefined>,
): IENode[] => {
  if (!lookup) {
    return nodes;
  }
  return nodes.map((node) => {
    const currentPath = [...prefix, node.label];
    if (node.type === 'container') {
      const container = node as IEContainer;
      return {
        ...container,
        children: applyOverridesToNodes(container.children, lookup, currentPath, valueSource),
      };
    }
    const leaf = node as IELeaf;
    const pathKey = normalizePathKey(currentPath);
    const nextValue = resolveOverrideValue(leaf, pathKey, lookup);
    if (nextValue === undefined) {
      return leaf;
    }
    return {
      ...leaf,
      value: nextValue,
      displayValue: nextValue,
      ...(valueSource ? { valueSource } : {}),
    };
  });
};

export const markDefaultValueSource = (nodes: IENode[] = []): IENode[] =>
  nodes.map((node) => {
    if (node.type === 'container') {
      const container = node as IEContainer;
      return {
        ...container,
        children: markDefaultValueSource(container.children),
      };
    }
    const leaf = node as IELeaf;
    if (leaf.valueSource) {
      return leaf;
    }
    return { ...leaf, valueSource: 'default' };
  });
