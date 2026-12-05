import type { TestStep } from '../types/ie';

export interface CaptureOrderChange {
  captureId: string;
  changedPositions: number;
}

/** Compare scenario order only within each independent capture's frame-number domain. */
export function findCaptureOrderChanges(steps: TestStep[]): CaptureOrderChange[] {
  const captures = new Map<string, { captureId: string; messages: Array<{ id: string; frame: number }> }>();
  for (const step of steps) {
    if (step.type !== 'message' || !step.capture?.captureId || step.capture.logEvidence) continue;
    const frames = step.capture.frames.filter(frame => Number.isInteger(frame) && frame > 0);
    if (!frames.length) continue;
    const capture = step.capture;
    const domain = JSON.stringify([capture.captureId,
      capture.pcapSha256 || capture.sourcePcapUrl || capture.evidenceKind || 'pcap']);
    const group = captures.get(domain) || { captureId: capture.captureId, messages: [] };
    group.messages.push({ id: step.id, frame: Math.min(...frames) });
    captures.set(domain, group);
  }

  return [...captures.values()].flatMap(({ captureId, messages }) => {
    if (messages.length < 2) return [];
    const frameOrder = [...messages].sort((left, right) => left.frame - right.frame);
    const changedPositions = messages.reduce((count, message, index) =>
      count + Number(message.id !== frameOrder[index].id), 0);
    return changedPositions ? [{ captureId, changedPositions }] : [];
  });
}

