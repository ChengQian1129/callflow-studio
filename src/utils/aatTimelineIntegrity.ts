export const isApplicationReceiptKind = (kind?: string): boolean => ['appserver_receipt', 'application_receipt'].includes(kind || '');

/** Validate the full trace before filtering/folding can conceal broken ordering. */
export interface ReleaseCompletionProof {
  command_id: string; rrc_release_id: string; complete_id: string;
  command_frame: number; rrc_release_frame: number; complete_frame: number;
  packet_order_verified: boolean; worker_completion_verified: boolean;
  scope: string;
}

interface Trace {
  capture_id: string;
  signaling_flow_reproduced?: boolean;
  chronology_notice?: string;
  chronology_audit?: { observations?: Array<{ message_ids: string[]; note: string }>;
    timestamp_inversion_pairs?: Array<{ first_id: string; next_id: string; first_frames: number[]; next_frames: number[]; first_timestamp: number; next_timestamp: number }>;
    context_release_completion?: ReleaseCompletionProof };
  steps: Array<{ id: string; protocol?: string; messageName?: string; source?: string; target?: string;
    direction?: 'uplink' | 'downlink'; timing_note?: string; capture: {
    ranUeId?: string | number | null; amfUeId?: string | number | null;
    captureId: string; frames: number[]; timestamp?: number; timelinePosition?: number; evidenceKind?: string;
  } }>;
}

export function aatTimelineIntegrity(trace: Trace): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  const anchors = new Map<number, number>();
  const modern = trace.signaling_flow_reproduced || trace.steps.some(step => step.capture.timestamp !== undefined);
  for (const step of trace.steps) {
    const c = step.capture;
    const issue = (text: string) => issues.push(`${step.id}: ${text}`);
    if (ids.has(step.id)) issue('Duplicate event ID; message references are ambiguous');
    ids.add(step.id);
    if (c.captureId !== trace.capture_id) issue('Event belongs to a different run');
    if (c.frames.some(frame => !Number.isInteger(frame) || frame < 1)) issue('Invalid source frame number');
    if (c.timelinePosition !== undefined && !Number.isFinite(c.timelinePosition)) issue('Invalid timeline position');
    if (step.protocol === 'RRC') {
      const expectedDirection = step.source === 'UE' && ['gNB', 'eNB'].includes(step.target || '') ? 'uplink'
        : ['gNB', 'eNB'].includes(step.source || '') && step.target === 'UE' ? 'downlink' : undefined;
      if (expectedDirection && step.direction !== expectedDirection) {
        issue(`RRC direction does not match its endpoints: ${step.source} → ${step.target} should be ${expectedDirection}`);
      }
    }
    if (!modern) continue; // Historical partial records do not claim a time-certified flow.
    if (!Number.isFinite(c.timestamp)) { issue('Missing a valid event timestamp'); continue; }
    if (c.evidenceKind === 'pcap_frame') {
      if (!c.frames.length) { issue('Signaling event has no source frame'); continue; }
      const frame = Math.min(...c.frames);
      if (anchors.has(frame) && anchors.get(frame) !== c.timestamp) issue('Protocol layers on the same frame have different timestamps');
      anchors.set(frame, c.timestamp!);
      if (c.timelinePosition !== undefined && c.timelinePosition !== frame) issue('Signaling position overrides source frame order');
    }
    if (isApplicationReceiptKind(c.evidenceKind) && c.frames.length) issue('Application receipt incorrectly uses packet frame numbers');
    if (c.evidenceKind === 'native_rrc_endpoint_records' && c.frames.length) issue('Native RRC endpoint record incorrectly uses packet frame numbers');
  }
  const ordered = [...anchors].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1], b = ordered[i];
    if (a[1] <= b[1]) continue;
    const disclosed = trace.chronology_audit?.timestamp_inversion_pairs?.some(pair => {
      const first = trace.steps.find(s => s.id === pair.first_id);
      const next = trace.steps.find(s => s.id === pair.next_id);
      return first && next && Math.min(...first.capture.frames) === a[0] && Math.min(...next.capture.frames) === b[0]
        && pair.first_frames.join() === first.capture.frames.join() && pair.next_frames.join() === next.capture.frames.join()
        && pair.first_timestamp === a[1] && pair.next_timestamp === b[1]
        && trace.chronology_audit?.observations?.some(o => o.message_ids.includes(pair.first_id) && o.message_ids.includes(pair.next_id));
    });
    if (!disclosed) issues.push('Packet timestamps are out of order without a source-frame timing audit');
  }
  if (modern) for (const step of trace.steps) {
    const c = step.capture;
    if (!(c.evidenceKind === 'user_plane_pcap' || c.evidenceKind === 'native_rrc_endpoint_records' || isApplicationReceiptKind(c.evidenceKind)) || !Number.isFinite(c.timestamp)) continue;
    const time = c.timestamp!;
    if (!ordered.length || time < Math.min(...ordered.map(a => a[1])) || time > Math.max(...ordered.map(a => a[1]))) {
      issues.push(`${step.id}: Event timestamp falls outside the signaling window`); continue;
    }
    const exact = ordered.filter(a => a[1] === time);
    const brackets = ordered.flatMap((a, i) => i + 1 < ordered.length && a[1] < time && time < ordered[i + 1][1] ? [[a, ordered[i + 1]]] : []);
    const inverted = ordered.some((a, i) => i + 1 < ordered.length && ordered[i + 1][1] < time && time < a[1]);
    if (inverted || (!exact.length && brackets.length !== 1) || (exact.length > 0 && brackets.length > 0)) {
      issues.push(`${step.id}: Local timing is ambiguous; the event cannot be positioned reliably`); continue;
    }
    const expected = exact.length ? Math.max(...exact.map(a => a[0])) : brackets[0][0][0] + (brackets[0][1][0] - brackets[0][0][0]) * (time - brackets[0][0][1]) / (brackets[0][1][1] - brackets[0][0][1]);
    if (!Number.isFinite(c.timelinePosition) || Math.abs(c.timelinePosition! - expected) > 1e-6) {
      issues.push(`${step.id}: Display position does not match the event timestamp`);
    }
  }
  if (trace.signaling_flow_reproduced && (!trace.chronology_notice || !trace.chronology_audit)) {
    issues.push('Reproduced trace is missing its timing audit or display note');
  }
  for (const observation of trace.chronology_audit?.observations || []) {
    if (!observation.message_ids.length || !observation.note) issues.push('Timing audit note is incomplete');
    for (const id of observation.message_ids) {
      if (!trace.steps.find(step => step.id === id)?.timing_note?.includes(observation.note)) {
        issues.push(`${id}: Disclosed timing limitation is missing from the message details`);
      }
    }
  }
  // A corrected normal-idle claim must survive independent checks of its exact
  // events. Notes/booleans cannot override contradictory packets. Other release
  // branches (RLF, suspend, handover) need their own contract.
  const proof = trace.chronology_audit?.context_release_completion;
  if (proof) {
    const command = trace.steps.find(s => s.id === proof.command_id);
    const radio = trace.steps.find(s => s.id === proof.rrc_release_id);
    const complete = trace.steps.find(s => s.id === proof.complete_id);
    const matches = (s: typeof command, protocol: string, name: string, source: string, target: string, frame: number) =>
      s?.protocol === protocol && s.messageName === name && s.source === source && s.target === target
      && s.capture.evidenceKind === 'pcap_frame' && Math.min(...s.capture.frames) === frame;
    const identityMatches = command && complete && (['ranUeId', 'amfUeId'] as const).every(key =>
      command.capture[key] !== undefined && command.capture[key] !== null && command.capture[key] !== ''
      && command.capture[key] === complete.capture[key]);
    if (!matches(command, 'NGAP', 'UEContextReleaseCommand', 'AMF', 'gNB', proof.command_frame)
        || !matches(radio, 'RRC', 'RRCRelease', 'gNB', 'UE', proof.rrc_release_frame)
        || !matches(complete, 'NGAP', 'UEContextReleaseComplete', 'gNB', 'AMF', proof.complete_frame)
        || !identityMatches || !proof.packet_order_verified || !proof.worker_completion_verified || !proof.scope
        || !(command!.capture.timestamp! < radio!.capture.timestamp! && radio!.capture.timestamp! < complete!.capture.timestamp!)) {
      issues.push('Invalid connection release proof: verify the same context across Command → RRCRelease → Complete and confirm cleanup');
    }
  }
  // Historical traces without a corrected proof retain their explicit limitation.
  const radioRelease = trace.steps.find(step => step.protocol === 'RRC' && step.messageName === 'RRCRelease');
  for (const complete of trace.steps.filter(step => step.protocol === 'NGAP' && step.messageName === 'UEContextReleaseComplete')) {
    if (radioRelease && Number.isFinite(complete.capture.timestamp) && Number.isFinite(radioRelease.capture.timestamp)
        && complete.capture.timestamp! <= radioRelease.capture.timestamp!
        && (!complete.timing_note || !radioRelease.timing_note)) {
      issues.push(`${complete.id}: Release confirmation precedes radio release without an explicit simulator timing limitation`);
    }
  }
  return [...new Set(issues)];
}
