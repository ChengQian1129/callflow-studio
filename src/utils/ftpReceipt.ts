interface Field {
  id?: string;
  label?: string;
  type?: string;
  value?: unknown;
  children?: readonly Field[];
}

interface FtpSourceInstruction {
  original_step: number;
  sub_type?: string;
  local_alignment?: {
    status?: string;
    local_messages?: { message_id?: string }[];
  };
}

interface FtpOperationReceipt {
  id: string;
  type: 'generic';
  title: string;
  children: Field[];
  operation?: {
    evidence?: { basis?: string; captureId?: string };
  };
}

/** Classify by explicit receipt schema, never its human-facing title. */
export function ftpReceiptMetadata(fields: readonly Field[]) {
  const children = fields.flatMap(field => field.children || []);
  const nodes = (label: string) => children.filter(field => field.label === label);
  const field = (label: string) => nodes(label).length === 1 ? nodes(label)[0] : undefined;
  const value = (label: string) => field(label)?.value;
  const nestedValues = (container: Field | undefined): Record<string, unknown> => Object.fromEntries(
    (container?.children || []).filter(child => child.label)
      .map(child => [child.label!, child.value ?? nestedValues(child)]),
  );
  if (value('application_type') !== 'FTP') return undefined;
  return {
    applicationType: 'FTP' as const,
    phase: value('phase'), sourceStep: Number(value('source_step')), psi: value('psi'), psiFieldId: field('psi')?.id,
    operation: value('operation'), filePath: value('file_path'), fileBytes: value('file_bytes'),
    fileSha256: value('file_sha256'), localActor: value('local_actor'),
    role: value('role'), ueIp: value('ue_ip'), serverIp: value('server_ip'),
    session: nestedValues(field('session')),
    branch: nestedValues(field('branch')),
    fieldIds: Object.fromEntries(children.filter(child => child.id && !child.children?.length)
      .map(child => [child.label!, child.id!])),
    commands: (field('control_commands')?.children || []).map(child => child.value),
    replies: (field('control_replies')?.children || []).map(child => child.value),
    wireDomains: (field('wire_evidence')?.children || []).map(domain => {
      const property = (name: string) => domain.children?.find(child => child.label === name);
      return { domain: property('domain')?.value, file: property('file')?.value,
        pcapSha256: property('pcapSha256')?.value,
        frames: (property('frames')?.children || []).map(child => Number(child.value)),
        dataFrames: (property('connections')?.children || [])
          .find(connection => connection.label === 'data')?.children
          ?.find(item => item.label === 'data_frames')?.children?.map(child => Number(child.value)) || [],
        clientSha256: (property('connections')?.children || [])
          .find(connection => connection.label === 'data')?.children
          ?.find(item => item.label === 'client_sha256')?.value,
        serverSha256: (property('connections')?.children || [])
          .find(connection => connection.label === 'data')?.children
          ?.find(item => item.label === 'server_sha256')?.value,
        clientSegments: (property('connections')?.children || [])
          .find(connection => connection.label === 'data')?.children
          ?.find(item => item.label === 'client_segments')?.children?.length ?? 0,
        serverSegments: (property('connections')?.children || [])
          .find(connection => connection.label === 'data')?.children
          ?.find(item => item.label === 'server_segments')?.children?.length ?? 0 };
    }),
  };
}

function ftpMetadata(receipt: FtpOperationReceipt) {
  return ftpReceiptMetadata(receipt.children);
}

interface FtpMessage {
  type: 'message';
}

function sourceInstruction(receipt: FtpOperationReceipt, metadata: NonNullable<ReturnType<typeof ftpMetadata>>,
  sources: readonly FtpSourceInstruction[]) {
  const actor = metadata.branch.ue || metadata.localActor;
  if (receipt.operation?.evidence?.basis !== 'execution_record'
      || metadata.role !== 'UE' || !actor
      || (metadata.branch.ue && metadata.branch.ue !== metadata.localActor)
      || metadata.session.psi !== metadata.psi || metadata.session.ue_ip !== metadata.ueIp) return undefined;
  return sources.find(source => source.original_step === metadata.sourceStep
    && /^ftp$/i.test(source.sub_type || '')
    && source.local_alignment?.status === 'matched'
    && source.local_alignment.local_messages?.some(message => message.message_id === receipt.id));
}

function receiptPairMatches(start: NonNullable<ReturnType<typeof ftpMetadata>>,
  complete: NonNullable<ReturnType<typeof ftpMetadata>>) {
  const n3 = (metadata: typeof start) => metadata.wireDomains.filter(domain => domain.domain === 'N3 GTP-U');
  const startN3 = n3(start);
  const completeN3 = n3(complete);
  return start.phase === 'started' && complete.phase === 'completed'
    && start.operation === complete.operation && ['GET', 'PUT'].includes(String(start.operation))
    && start.filePath === complete.filePath && start.fileBytes === complete.fileBytes
    && start.psi === complete.psi && start.role === complete.role && start.role === 'UE'
    && start.localActor === complete.localActor
    && start.ueIp === complete.ueIp && start.serverIp === complete.serverIp
    && JSON.stringify(start.session) === JSON.stringify(complete.session)
    && JSON.stringify(start.branch) === JSON.stringify(complete.branch)
    && startN3.length === 1 && completeN3.length === 1
    && startN3[0].file === 'signaling.pcap' && completeN3[0].file === 'signaling.pcap'
    && startN3[0].pcapSha256 === completeN3[0].pcapSha256
    && startN3[0].frames.length > 0
    && startN3[0].frames.join(',') === completeN3[0].frames.join(',');
}

function hasBoundFtpPath(metadata: NonNullable<ReturnType<typeof ftpMetadata>>) {
  const session = metadata.session;
  const n3 = metadata.wireDomains.filter(domain => domain.domain === 'N3 GTP-U');
  const n3Domain = n3[0];
  const direction = metadata.operation === 'GET' ? 'DL' : metadata.operation === 'PUT' ? 'UL' : undefined;
  const ranEndpoint = metadata.branch.gnb || session.ran_ip;
  const expectedFileHash = String(metadata.fileSha256 || '').toLowerCase();
  const sentSegments = direction === 'DL' ? n3Domain?.serverSegments : n3Domain?.clientSegments;
  const receivedSegments = direction === 'DL' ? n3Domain?.clientSegments : n3Domain?.serverSegments;
  const sentHash = direction === 'DL' ? n3Domain?.serverSha256 : n3Domain?.clientSha256;
  const receivedHash = direction === 'DL' ? n3Domain?.clientSha256 : n3Domain?.serverSha256;
  return !!direction && typeof session.upf_ip === 'string' && !!session.upf_ip
    && typeof session.ran_ip === 'string' && !!session.ran_ip && session.upf_ip !== session.ran_ip
    && Number.isSafeInteger(Number(session.uplink_teid)) && Number(session.uplink_teid) > 0
    && Number.isSafeInteger(Number(session.downlink_teid)) && Number(session.downlink_teid) > 0
    && typeof ranEndpoint === 'string' && !!ranEndpoint
    && n3.length === 1 && n3Domain.file === 'signaling.pcap'
    && n3Domain.frames.length > 0 && n3Domain.dataFrames.length > 0
    && n3Domain.dataFrames.every(frame => n3Domain.frames.includes(frame))
    && Number(sentSegments) === n3Domain.dataFrames.length && Number(sentSegments) > 0
    && Number(receivedSegments) === 0
    && sentHash === expectedFileHash && receivedHash === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
}

export interface FtpPayloadProjection {
  direction: 'UL' | 'DL';
  packetCount: number;
  path: string[];
  target: string;
  title: string;
  description: string;
}

/** Bind an FTP flow to its source step, endpoint receipts and exact N3 carrier frames. */
export function projectFtpPayloadFlows(steps: readonly (FtpMessage | FtpOperationReceipt)[],
  sources: readonly FtpSourceInstruction[]): Map<string, FtpPayloadProjection> {
  const receipts = steps.filter((step): step is FtpOperationReceipt => step.type === 'generic'
    && step.operation?.evidence?.basis === 'execution_record');
  const result = new Map<string, FtpPayloadProjection>();
  const candidates = receipts.flatMap(receipt => {
    const start = ftpMetadata(receipt);
    if (!start || start.phase !== 'started' || !sourceInstruction(receipt, start, sources)
        || !hasBoundFtpPath(start)) return [];
    const completeReceipt = receipts.find(candidate => {
      const complete = ftpMetadata(candidate);
      return complete?.sourceStep === start.sourceStep && complete.phase === 'completed'
        && sourceInstruction(candidate, complete, sources) !== undefined;
    });
    const complete = completeReceipt && ftpMetadata(completeReceipt);
    if (!completeReceipt || !complete || !receiptPairMatches(start, complete) || !hasBoundFtpPath(complete)) return [];
    return [{ receipt, start, completeReceipt, complete }];
  });
  const ownerOf = (metadata: NonNullable<ReturnType<typeof ftpMetadata>>) =>
    String(metadata.branch.ue || `${metadata.localActor}:${metadata.ueIp}`);
  const ueOwners = [...new Set(candidates.map(({ start }) => ownerOf(start)))];
  const ueLabels = new Map(ueOwners.map((owner, index) => [owner, ueOwners.length > 1 ? `UE ${index + 1}` : 'UE']));

  for (const { receipt, start, completeReceipt, complete } of candidates) {

    const n3 = start.wireDomains.find(domain => domain.domain === 'N3 GTP-U');
    const captureId = receipt.operation?.evidence?.captureId;
    if (!n3 || typeof n3.pcapSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(n3.pcapSha256)
        || !captureId || !Array.isArray(n3.frames)
        || n3.frames.some(frame => !Number.isSafeInteger(frame) || frame <= 0)
        || new Set(n3.frames).size !== n3.frames.length) continue;
    const direction = start.operation === 'GET' ? 'DL' : 'UL';
    const ue = ueLabels.get(ownerOf(start)) || 'UE';
    const path = direction === 'DL'
      ? ['AppServer', 'UPF', 'gNB', ue]
      : [ue, 'gNB', 'UPF', 'AppServer'];
    const bytes = Number(start.fileBytes);
    const fileBytes = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
    const title = `FTP ${direction === 'DL' ? 'download' : 'upload'} · ${String(start.filePath || 'file transfer')}`;
    result.set(receipt.id, {
      direction,
      packetCount: n3.dataFrames.length,
      path,
      target: path[path.length - 1],
      title,
      description: `FTP ${start.operation} · ${String(start.filePath || 'file transfer')}`
        + (fileBytes === undefined ? '' : ` · ${fileBytes.toLocaleString('en-US')} bytes`),
    });
    result.set(completeReceipt.id, {
      direction,
      packetCount: n3.dataFrames.length,
      path: [],
      target: ue,
      title: `FTP ${direction === 'DL' ? 'download' : 'upload'} complete · ${String(start.filePath || 'file transfer')}`,
      description: `FTP ${start.operation} completed · ${String(start.filePath || 'file transfer')}`
        + (fileBytes === undefined ? '' : ` · ${fileBytes.toLocaleString('en-US')} bytes`),
    });
  }
  return result;
}
