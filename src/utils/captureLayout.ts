import { parseNodeLabel, type NodeEdge } from './nodeLayout';

type LayoutStep = {
  protocol: string;
  source?: string;
  target?: string;
  from_role?: string;
  to_role?: string;
  capture?: {
    transport: string;
    evidenceKind?: string;
    srcIp: string;
    dstIp: string;
    srcPort: string;
    dstPort: string;
  };
};

/** User-plane carriers should not dominate the shared control-plane lane order. */
export function isUserPlaneLayoutStep(step: Pick<LayoutStep, 'protocol' | 'capture'>): boolean {
  const protocol = step.protocol.trim().toUpperCase();
  return protocol === 'GTP-U' || protocol === 'GTPV1-U'
    || step.capture?.evidenceKind === 'user_plane_pcap';
}

/** Supply physical adjacency to the original lane sorter without changing NAS arrows. */
export function captureLayoutEdges(
  step: LayoutStep,
  steps: readonly LayoutStep[],
  logicalEdge: NodeEdge,
  useInstanceLanes: boolean,
): NodeEdge[] {
  const capture = step.capture;
  const roles = logicalEdge.map(node => parseNodeLabel(node).baseRole);
  if (step.protocol !== 'NAS-5GS' || capture?.transport !== 'SCTP' || !roles.includes('UE') || !roles.includes('AMF')) {
    return [logicalEdge];
  }
  const endpoint = (ip: string, port: string) => ip + ':' + port;
  const association = [endpoint(capture.srcIp, capture.srcPort), endpoint(capture.dstIp, capture.dstPort)].sort().join('|');
  const relays = new Map<string, NodeEdge>();
  for (const candidate of steps) {
    const wire = candidate.capture;
    if (candidate.protocol !== 'NGAP' || wire?.transport !== 'SCTP') continue;
    const pair: NodeEdge = useInstanceLanes
      ? [candidate.from_role || candidate.source || '', candidate.to_role || candidate.target || '']
      : [candidate.source || '', candidate.target || ''];
    const gnb = pair.find(node => parseNodeLabel(node).baseRole === 'gNB');
    const amf = pair.find(node => parseNodeLabel(node).baseRole === 'AMF');
    if (!gnb || !amf || !logicalEdge.includes(amf)) continue;
    const other = [endpoint(wire.srcIp, wire.srcPort), endpoint(wire.dstIp, wire.dstPort)].sort().join('|');
    if (association === other) relays.set(gnb, [gnb, amf]);
  }
  // Do not guess a relay when capture evidence cannot identify one unique gNB.
  if (relays.size !== 1) return [logicalEdge];
  const [gnb, amf] = [...relays.values()][0];
  const ue = logicalEdge[roles.indexOf('UE')];
  return [[ue, gnb], [gnb, amf]];
}
