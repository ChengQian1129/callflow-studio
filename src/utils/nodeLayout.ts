export const DEFAULT_ROLE_PRIORITY: readonly string[] = [
  'UE', 'Originating_UE', 'Calling_UE', 'MS', 'TE', 'Terminating_UE', 'Called_UE',
  'eNB', 'gNB', 'NodeB', 'RNC', 'BSC', 'MME', 'AMF', 'SCP', 'SMF', 'UPF',
  'SGSN-MME', 'SGW', 'SGW-C', 'SGW-U', 'PGW', 'PGW-C', 'PGW-U', 'HSS', 'AUSF', 'UDM', 'UDR', 'PCF',
  'NSSF', 'NRF', 'EIR', 'SMSF', 'MSC', 'SGSN', 'GGSN', 'HLR', 'VLR', 'SMSC', 'STP', 'IPX',
  'RADIUS', 'CHF',
];

export type NodeEdge = readonly [string, string];

export type ParsedNodeLabel = {
  raw: string;
  baseRole: string;
  instanceNum: number | null;
};

export const parseNodeLabel = (raw: string | undefined | null): ParsedNodeLabel => {
  const value = String(raw ?? '').trim() || 'UE';
  const withoutRoleSuffix = value.split('$', 1)[0];
  const baseRole = (withoutRoleSuffix.split('#', 1)[0] || '').trim() || 'UE';
  const match = value.match(/#(\d+)\s*$/);
  const instanceNum = match ? Number(match[1]) : null;
  return { raw: value, baseRole, instanceNum: Number.isFinite(instanceNum) ? instanceNum : null };
};

export type OrderNodesOptions = {
  anchorBaseRoles?: readonly string[];
  rolePriority?: readonly string[];
  secondaryEdges?: readonly NodeEdge[];
};

const normalizeRoleKey = (role: string) => role.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/\d+$/, '');

const isUserEndpointRole = (role: string) => [
  'UE', 'MS', 'TE', 'ORIGINATINGUE', 'TERMINATINGUE', 'CALLINGUE', 'CALLEDUE',
].includes(normalizeRoleKey(role));

const RADIO_ACCESS_ROLES = new Set(['ENB', 'ENODEB', 'GNODEB', 'GNB', 'NODEB', 'RNC', 'BSC']);
const PACKET_CORE_ROLES = new Set([
  'PACKETCORE', 'PACKETCORENETWORK', 'CORENETWORK', 'EPC', '5GC', '5GCORE', 'MME', 'AMF', 'SMF', 'UPF',
  'SGW', 'SGWC', 'SGWU', 'PGW', 'PGWC', 'PGWU', 'SGSN', 'SGSNMME', 'GGSN', 'HSS', 'AUSF', 'UDM', 'UDR', 'PCF', 'NSSF',
  'NRF', 'EIR', 'SMSF', 'NEF', 'CHF', 'BSF', 'SCP', 'N3IWF', 'TNGF', 'TWIF', 'UDSF', 'UCMF',
]);
const IMS_ROLE_NAMES = new Set([
  'CSCF', 'PCSCF', 'ICSCF', 'SCSCF', 'ECSCF', 'ACSCF', 'TCSCF', 'BGCF', 'MGCF', 'MRF', 'MRFC', 'MRFP',
  'TAS', 'IBCF', 'ISBCF', 'IMSSF', 'ENUM', 'SLF', 'HOMESUBSCRIBERSERVER', 'SBC', 'ATCF', 'ATGW',
  'IMMGW', 'IPSMGW', 'MRB', 'AF', 'AS', 'SIPAS', 'SIPSERVER', 'MMTELAS',
]);
const networkLayerRank = (baseRole: string, payloadRoles: ReadonlySet<string>): number => {
  const key = normalizeRoleKey(baseRole);
  if (isUserEndpointRole(baseRole)) return 0;
  if (RADIO_ACCESS_ROLES.has(key)) return 1;
  if (PACKET_CORE_ROLES.has(key) || key.includes('PACKETCORE')) return 2;
  if (key === 'APPSERVER' && payloadRoles.has(key)) return 2;
  if (key.includes('IMS') || key.includes('CSCF') || IMS_ROLE_NAMES.has(key)) return 3;
  return 4;
};

const buildAdjacency = (nodes: readonly string[], edges: readonly NodeEdge[]) => {
  const adj = new Map<string, Set<string>>();
  nodes.forEach(node => adj.set(node, new Set()));
  edges.forEach(([left, right]) => {
    if (!adj.has(left)) adj.set(left, new Set());
    if (!adj.has(right)) adj.set(right, new Set());
    adj.get(left)!.add(right);
    adj.get(right)!.add(left);
  });
  return adj;
};

const computeDistances = (nodes: readonly string[], edges: readonly NodeEdge[], anchors: readonly string[]) => {
  const adj = buildAdjacency(nodes, edges);
  const distances = new Map<string, number>();
  const queue: string[] = [];
  anchors.forEach(anchor => {
    if (adj.has(anchor) && !distances.has(anchor)) {
      distances.set(anchor, 0);
      queue.push(anchor);
    }
  });
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const node = queue[cursor];
    for (const neighbor of adj.get(node) ?? []) {
      if (distances.has(neighbor)) continue;
      distances.set(neighbor, distances.get(node)! + 1);
      queue.push(neighbor);
    }
  }
  return distances;
};

const chooseAnchors = (
  nodes: readonly string[], parsed: readonly ParsedNodeLabel[], anchorBaseRoles: readonly string[], rolePriority: readonly string[],
): string[] => {
  const byRole = new Map<string, string[]>();
  parsed.forEach(({ raw, baseRole }) => byRole.set(baseRole, [...(byRole.get(baseRole) ?? []), raw]));
  for (const role of anchorBaseRoles) {
    const bucket = role === 'UE'
      ? (byRole.get('UE') ?? ['Originating_UE', 'Calling_UE', 'MS', 'TE', 'Terminating_UE', 'Called_UE']
        .flatMap(endpoint => byRole.get(endpoint) ?? []))
      : byRole.get(role);
    if (bucket?.length) return bucket;
  }
  for (const role of rolePriority) {
    const bucket = byRole.get(role);
    if (bucket?.length) return bucket;
  }
  return nodes.length ? [nodes[0]] : [];
};

const edgeSpan = (order: readonly string[], edges: readonly NodeEdge[]): number => {
  const positions = new Map(order.map((node, index) => [node, index]));
  return edges.reduce((total, [left, right]) => {
    const a = positions.get(left);
    const b = positions.get(right);
    return a === undefined || b === undefined ? total : total + Math.abs(a - b);
  }, 0);
};

const roleGroups = (order: readonly string[]): string[][] => {
  const groups = new Map<string, string[]>();
  order.forEach(node => {
    const role = parseNodeLabel(node).baseRole;
    groups.set(role, [...(groups.get(role) ?? []), node]);
  });
  return [...groups.values()];
};

const permutations = (groups: readonly string[][]): string[][] => {
  const result: string[][] = [];
  const visit = (remaining: readonly string[][], current: string[][]) => {
    if (!remaining.length) {
      result.push(current.flat());
      return;
    }
    remaining.forEach((group, index) => visit(
      [...remaining.slice(0, index), ...remaining.slice(index + 1)], [...current, group],
    ));
  };
  visit(groups, []);
  return result;
};

const neighborhoodOrders = (groups: readonly string[][]): string[][] => {
  const result: string[][] = [];
  const seen = new Set<string>();
  const add = (candidate: string[][]) => {
    const key = candidate.map(group => group[0]).join('\0');
    if (seen.has(key)) return;
    seen.add(key);
    result.push(candidate.flat());
  };
  for (let from = 0; from < groups.length; from++) {
    for (let to = 0; to < groups.length; to++) {
      if (from === to) continue;
      const moved = groups.slice();
      const [group] = moved.splice(from, 1);
      moved.splice(to, 0, group);
      add(moved);
    }
  }
  return result;
};

const replaceLayer = (order: readonly string[], layerNodes: ReadonlySet<string>, replacement: readonly string[]) => {
  let cursor = 0;
  return order.map(node => layerNodes.has(node) ? replacement[cursor++] : node);
};

const orderDistance = (order: readonly string[], reference: readonly string[]) => {
  const ranks = new Map(reference.map((node, index) => [node, index]));
  return order.reduce((total, node, index) => total + Math.abs(index - (ranks.get(node) ?? index)), 0);
};

const preservesCorePath = (order: readonly string[], secondaryEdges: readonly NodeEdge[]) => {
  const positions = new Map(order.map((node, index) => [normalizeRoleKey(parseNodeLabel(node).baseRole), index]));
  const before = (left: string, right: string) => {
    const a = positions.get(left);
    const b = positions.get(right);
    return a === undefined || b === undefined || a < b;
  };
  if (!before('SGSNMME', 'SGWC') || !before('SGWC', 'SGWU')) return false;
  const payloadRoles = new Set(secondaryEdges.flatMap(([left, right]) => [left, right])
    .map(node => normalizeRoleKey(parseNodeLabel(node).baseRole)));
  if (payloadRoles.has('APPSERVER') && payloadRoles.has('PGWU') && !before('PGWU', 'APPSERVER')) return false;
  return true;
};

const compareBaseOrder = (a: string, b: string, priorityIndex: ReadonlyMap<string, number>, distances: ReadonlyMap<string, number>) => {
  const pa = parseNodeLabel(a);
  const pb = parseNodeLabel(b);
  const da = distances.get(a) ?? Number.POSITIVE_INFINITY;
  const db = distances.get(b) ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  const ra = priorityIndex.get(pa.baseRole) ?? Number.POSITIVE_INFINITY;
  const rb = priorityIndex.get(pb.baseRole) ?? Number.POSITIVE_INFINITY;
  if (ra !== rb) return ra - rb;
  if (pa.baseRole !== pb.baseRole) return pa.baseRole.localeCompare(pb.baseRole);
  if (pa.instanceNum != null && pb.instanceNum != null && pa.instanceNum !== pb.instanceNum) return pa.instanceNum - pb.instanceNum;
  if (pa.instanceNum != null && pb.instanceNum == null) return -1;
  if (pa.instanceNum == null && pb.instanceNum != null) return 1;
  return pa.raw.localeCompare(pb.raw);
};

/** Orders network lanes by architecture, then refines peer placement with captured traffic. */
export const orderNodesForSwimlane = (
  nodesInput: readonly string[], edges: readonly NodeEdge[], options: OrderNodesOptions = {},
): string[] => {
  const nodes = Array.from(new Set(nodesInput.map(node => String(node ?? '').trim()).filter(Boolean)));
  if (!nodes.length) return [];

  const rolePriority = options.rolePriority?.length ? options.rolePriority : DEFAULT_ROLE_PRIORITY;
  const parsed = nodes.map(parseNodeLabel);
  const anchors = chooseAnchors(nodes, parsed, options.anchorBaseRoles?.length ? options.anchorBaseRoles : ['UE'], rolePriority);
  const distances = computeDistances(nodes, edges, anchors);
  const priorityIndex = new Map<string, number>();
  rolePriority.forEach((role, index) => { if (!priorityIndex.has(role)) priorityIndex.set(role, index); });
  const payloadRoles = new Set((options.secondaryEdges ?? []).flatMap(([left, right]) => [left, right])
    .map(node => normalizeRoleKey(parseNodeLabel(node).baseRole)));

  let baseline = nodes.slice().sort((a, b) => {
    const layer = networkLayerRank(parseNodeLabel(a).baseRole, new Set())
      - networkLayerRank(parseNodeLabel(b).baseRole, new Set());
    return layer || compareBaseOrder(a, b, priorityIndex, distances);
  });
  const makeLayers = (order: readonly string[], roles: ReadonlySet<string>) => {
    const result = new Map<number, string[]>();
    for (const node of order) {
      const layer = networkLayerRank(parseNodeLabel(node).baseRole, roles);
      result.set(layer, [...(result.get(layer) ?? []), node]);
    }
    return result;
  };

  const search = (start: string[], secondaryEdges: readonly NodeEdge[], signalLimit: number | null,
    searchLayers: ReadonlyMap<number, string[]>) => {
    let order = start;
    let signalSpan = edgeSpan(order, edges);
    let payloadSpan = edgeSpan(order, secondaryEdges);
    let changed = true;
    while (changed) {
      changed = false;
      let bestOrder: string[] | undefined;
      let bestSignalSpan = signalSpan;
      let bestPayloadSpan = payloadSpan;
      let bestDistance = orderDistance(order, start);
      for (const [layer, layerNodes] of searchLayers) {
        if (layer === 0) continue;
        const layerSet = new Set(layerNodes);
        const groups = roleGroups(order.filter(node => layerSet.has(node)));
        const candidates = groups.length <= 8 ? permutations(groups) : neighborhoodOrders(groups);
        for (const replacement of candidates) {
          const candidate = replaceLayer(order, layerSet, replacement);
          if (!preservesCorePath(candidate, secondaryEdges)) continue;
          const candidateSignalSpan = edgeSpan(candidate, edges);
          if (signalLimit !== null && candidateSignalSpan > signalLimit) continue;
          const candidatePayloadSpan = edgeSpan(candidate, secondaryEdges);
          const candidateDistance = orderDistance(candidate, start);
          const better = secondaryEdges.length
            ? candidatePayloadSpan < bestPayloadSpan
              || (candidatePayloadSpan === bestPayloadSpan && candidateSignalSpan < bestSignalSpan)
              || (candidatePayloadSpan === bestPayloadSpan && candidateSignalSpan === bestSignalSpan && candidateDistance < bestDistance)
            : candidateSignalSpan < bestSignalSpan
              || (candidateSignalSpan === bestSignalSpan && candidateDistance < bestDistance);
          if (better) {
            bestOrder = candidate;
            bestSignalSpan = candidateSignalSpan;
            bestPayloadSpan = candidatePayloadSpan;
            bestDistance = candidateDistance;
          }
        }
      }
      if (bestOrder) {
        order = bestOrder;
        signalSpan = bestSignalSpan;
        payloadSpan = bestPayloadSpan;
        changed = true;
      }
    }
    return { order, signalSpan };
  };

  baseline = search(baseline, [], null, makeLayers(baseline, new Set())).order;
  const secondaryEdges = options.secondaryEdges ?? [];
  if (!secondaryEdges.length) return baseline;
  const payloadSeed = baseline.slice().sort((a, b) => {
    const layer = networkLayerRank(parseNodeLabel(a).baseRole, payloadRoles)
      - networkLayerRank(parseNodeLabel(b).baseRole, payloadRoles);
    return layer || compareBaseOrder(a, b, priorityIndex, distances);
  });
  const signalLimit = edgeSpan(baseline, edges);
  const payloadAware = search(payloadSeed, secondaryEdges, signalLimit, makeLayers(payloadSeed, payloadRoles));
  if (payloadAware.signalSpan <= signalLimit) return payloadAware.order;
  const withoutAppServerBand = new Set([...payloadRoles].filter(role => role !== 'APPSERVER'));
  return search(baseline, secondaryEdges, signalLimit, makeLayers(baseline, withoutAppServerBand)).order;
};
