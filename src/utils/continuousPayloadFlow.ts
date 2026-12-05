import type { GenericStep, IENode, MessageStep, TestStep } from '../types/ie';

type SourcePayloadStep = {
  original_step: number;
  sub_type?: string;
  local_alignment?: {
    status?: string;
    local_messages?: { message_id?: string }[];
  };
};

type PacketWitness = {
  direction: 'UL' | 'DL';
  sequence: string;
  payloadHash: string;
  path: string[];
  messageIds: string[];
};

function value(nodes: readonly IENode[], label: string): string | undefined {
  const node = nodes.find(item => item.label.toLowerCase() === label.toLowerCase());
  return node?.type === 'leaf' ? String(node.value).trim() : undefined;
}

function container(nodes: readonly IENode[], label: string): IENode[] | undefined {
  const node = nodes.find(item => item.type === 'container' && item.label.toLowerCase() === label.toLowerCase());
  return node?.type === 'container' ? node.children : undefined;
}

function integer(nodes: readonly IENode[], label: string): number | undefined {
  const result = Number(value(nodes, label));
  return Number.isSafeInteger(result) && result >= 0 ? result : undefined;
}

function sourceInstruction(receipt: GenericStep, sources: readonly SourcePayloadStep[]): SourcePayloadStep | undefined {
  const root = container(receipt.children, 'UDP application receipt');
  const sourceStep = Number(root && value(root, 'source_step'));
  if (!Number.isSafeInteger(sourceStep) || receipt.operation?.evidence?.basis !== 'execution_record') return undefined;
  return sources.find(source => source.original_step === sourceStep
    && /^payload$/i.test(source.sub_type || '')
    && source.local_alignment?.status === 'matched'
    && source.local_alignment.local_messages?.some(message => message.message_id === receipt.id));
}

function packetWitnesses(
  receipt: GenericStep,
  source: SourcePayloadStep,
  messages: readonly MessageStep[],
): PacketWitness[] | undefined {
  const root = container(receipt.children, 'UDP application receipt');
  const window = root && container(root, 'continuous_payload');
  const packetList = window && container(window, 'payloads');
  const sourceRole = root && value(root, 'source_role');
  const destinationRole = root && value(root, 'destination_role');
  const recordingDirection = root && value(root, 'direction')?.toLowerCase();
  const receiptCapture = receipt.operation?.evidence?.captureId;
  if (!root || !window || !packetList?.length || !sourceRole || !destinationRole
      || !receiptCapture || source.local_alignment?.status !== 'matched') return undefined;

  const expectedCounts = container(window, 'sent_and_delivered_by_direction');
  if (!expectedCounts) return undefined;
  const counts = new Map(['UL', 'DL'].flatMap(direction => {
    const count = integer(expectedCounts, direction);
    return count === undefined ? [] : [[direction as 'UL' | 'DL', count] as const];
  }));
  if (!counts.size) return undefined;

  const grouped = new Map<'UL' | 'DL', PacketWitness[]>();
  for (const packetNodes of packetList) {
    if (packetNodes.type !== 'container') return undefined;
    const direction = value(packetNodes.children, 'direction')?.toUpperCase();
    const sequence = value(packetNodes.children, 'sequence');
    const payloadHash = value(packetNodes.children, 'payload_sha256');
    const wire = container(packetNodes.children, 'wire_chain');
    if ((direction !== 'UL' && direction !== 'DL') || !sequence || !payloadHash || !wire?.length) return undefined;

    const signalWitnesses = wire.filter(item => item.type === 'container'
      && value(item.children, 'capture_filename') === 'signaling.pcap'
      && !!value(item.children, 'messageId'));
    if (signalWitnesses.length !== 2) return undefined;
    const hops: [string, string][] = [];
    const messageIds: string[] = [];
    for (const witness of signalWitnesses) {
      if (witness.type !== 'container' || value(witness.children, 'payload_sha256') !== payloadHash) return undefined;
      const messageId = value(witness.children, 'messageId');
      const frame = integer(witness.children, 'frame');
      const pcapHash = value(witness.children, 'pcapSha256');
      if (!messageId || frame === undefined || !pcapHash) return undefined;
      const matches = messages.filter(message => message.id === messageId
        || message.capture?.messageIds.includes(messageId));
      if (matches.length !== 1) return undefined;
      const message = matches[0];
      if (message.protocol.toUpperCase() !== 'GTP-U' || message.capture?.captureId !== receiptCapture
          || message.capture.pcapSha256 !== pcapHash || !message.capture.frames.includes(frame)) return undefined;
      hops.push([message.source, message.target]);
      messageIds.push(message.id);
    }
    if (hops[0][1] !== hops[1][0]) return undefined;
    const orderedHops = hops;
    const bidirectional = recordingDirection === 'bidirectional';
    const start = bidirectional && direction === 'DL' ? destinationRole : sourceRole;
    const end = bidirectional && direction === 'DL' ? sourceRole : destinationRole;
    const path = [start, orderedHops[0][0], ...orderedHops.map(([, to]) => to), end];
    if (path[0] !== start || path.at(-1) !== end
        || path.some(role => !role || /^(?:Flow|Unknown node(?: \d+)?)$/i.test(role))) return undefined;

    const current = grouped.get(direction) || [];
    current.push({ direction, sequence, payloadHash, path, messageIds });
    grouped.set(direction, current);
  }

  const allDirections = [...grouped.keys()];
  if (!allDirections.length || allDirections.some(direction => counts.get(direction) !== grouped.get(direction)!.length)) return undefined;
  if ([...counts].some(([direction, count]) => count > 0 && !grouped.has(direction))) return undefined;
  for (const packets of grouped.values()) {
    if (new Set(packets.map(packet => packet.sequence)).size !== packets.length
        || packets.some(packet => packet.path.join('\0') !== packets[0].path.join('\0'))) return undefined;
  }
  return [...grouped.values()].flat();
}

/** Build a compact path only from endpoint receipts bound to the exact captured GTP-U frames. */
export function projectContinuousPayloadFlows(
  steps: readonly TestStep[],
  sources: readonly SourcePayloadStep[],
): { rows: GenericStep[]; hiddenMessageIds: Set<string> } {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message');
  const receipts = steps.filter((step): step is GenericStep => step.type === 'generic'
    && step.operation?.evidence?.basis === 'execution_record');
  const candidates = receipts.flatMap(receipt => {
    const source = sourceInstruction(receipt, sources);
    if (!source) return [];
    const packets = packetWitnesses(receipt, source, messages);
    if (!packets?.length) return [];
    return [{ receipt, packets }];
  }).sort((left, right) => right.packets.length - left.packets.length);

  const usedMessages = new Set<string>();
  const rows: GenericStep[] = [];
  for (const { receipt, packets } of candidates) {
    const ids = packets.flatMap(packet => packet.messageIds);
    if (ids.some(id => usedMessages.has(id))) continue;
    for (const id of ids) usedMessages.add(id);
    const byDirection = new Map<'UL' | 'DL', PacketWitness[]>();
    packets.forEach(packet => byDirection.set(packet.direction, [...(byDirection.get(packet.direction) || []), packet]));
    for (const [direction, directionalPackets] of byDirection) {
      const path = directionalPackets[0].path;
      rows.push({
        id: `payload-flow-${receipt.id}-${direction}`,
        type: 'generic',
        stepNumber: receipt.stepNumber,
        title: `${direction} payload · ${directionalPackets.length} packets`,
        children: [],
        operation: {
          kind: 'action',
          target: path[path.length - 1],
          participants: path,
          payloadFlow: { direction, packetCount: directionalPackets.length, path },
          phase: 'timeline',
          provenance: 'implementation',
          relatedStepIds: [receipt.id],
          evidence: receipt.operation?.evidence,
        },
      });
    }
  }
  return { rows, hiddenMessageIds: usedMessages };
}

/** Show the verified transfer interval before the receipt that closes it. */
export function placeContinuousPayloadFlows(
  steps: readonly TestStep[],
  rows: readonly GenericStep[],
): TestStep[] {
  const flowsByReceipt = new Map<string, GenericStep[]>();
  rows.forEach(row => {
    const receiptId = row.operation?.relatedStepIds?.[0];
    if (receiptId) flowsByReceipt.set(receiptId, [...(flowsByReceipt.get(receiptId) || []), row]);
  });
  return steps.flatMap(step => [...(flowsByReceipt.get(step.id) || []), step])
    .map((step, index) => ({ ...step, stepNumber: index + 1 }));
}
