export type SSEEvent = { event: string; data: string };

export function consumeSSEBuffer(input: string): { events: SSEEvent[]; buffer: string } {
  let buffer = input;
  const events: SSEEvent[] = [];
  let boundary = buffer.indexOf('\n\n');
  while (boundary !== -1) {
    const raw = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const cleaned = raw.replace(/\r/g, '');
    if (cleaned.trim()) {
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of cleaned.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        else if (line.trim()) dataLines.push(line.trim());
      }
      events.push({ event: eventName || 'message', data: dataLines.join('\n') });
    }
    boundary = buffer.indexOf('\n\n');
  }
  return { events, buffer };
}
