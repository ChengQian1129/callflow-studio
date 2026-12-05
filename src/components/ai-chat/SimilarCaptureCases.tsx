import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { MessageStep } from '../../types/ie';
import { captureImportJson } from '../../utils/captureImport';

type Conditions = { protocol: string; code: string; function: string; side?: string; procedure?: string; reason?: string };
type FrameReference = { frame: number; path: string };
type Result = {
  state: 'insufficient' | 'no-matches' | 'matched';
  observation: Partial<Conditions> & FrameReference & { sender: string;
    reasonEvidence?: FrameReference & { label: string };
    precedingSecurityModeCommand?: FrameReference;
    origin?: { sender: string; frame: number; path?: string }; basis?: 'same-run-evidence' | 'endpoint-transaction' };
  matches: { id: string | number; title: string; visibility: string; frame: number; path: string; sharedConditions: Conditions }[];
};

function conditions(value: Partial<Conditions>) {
  return [value.protocol, value.procedure, value.procedure && value.code ? `5GMM cause ${value.code}` : value.code,
    value.function, value.side && `${value.side} side`, value.reason].filter(Boolean).join(' · ');
}

function FrameLink({ frame, path }: FrameReference) {
  return <a className="text-blue-700 underline" href={path} target="_blank" rel="noopener noreferrer">Frame {frame}</a>;
}

export default function SimilarCaptureCases({ step, token, caseId, caseRevision }: {
  step?: MessageStep | null; token: string | null; caseId?: number | null; caseRevision?: number;
}) {
  const capture = step?.capture;
  const isRegistrationReject = step?.protocol === 'NAS-5GS' && /^registration reject$/i.test(step.messageName);
  if (!token || !capture?.assetId || !capture.pcapSha256 || capture.messageIds.length !== 1
      || (step?.protocol !== 'SIP' && !isRegistrationReject)) return null;
  const [messageId] = capture.messageIds;
  const identity = JSON.stringify([token, caseId, caseRevision, capture.assetId, capture.pcapSha256, capture.decodeRevision, messageId]);
  return <Lookup key={identity} token={token} caseId={caseId} caseRevision={caseRevision} assetId={capture.assetId}
    pcapSha256={capture.pcapSha256} decodeRevision={capture.decodeRevision} messageId={messageId} />;
}

function Lookup({ token, caseId, caseRevision, assetId, pcapSha256, decodeRevision, messageId }: {
  token: string; caseId?: number | null; caseRevision?: number; assetId: string; pcapSha256: string;
  decodeRevision?: string; messageId: string;
}) {
  const controller = useRef<AbortController>();
  const [state, setState] = useState<{ pending?: boolean; result?: Result; error?: string }>({});
  useEffect(() => () => controller.current?.abort(), []);

  async function search() {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setState({ pending: true });
    try {
      const result = await captureImportJson<Result>(`/api/capture-imports/${assetId}/similar-cases`, token, {
        method: 'POST', signal: request.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId, pcapSha256, decodeRevision, ...(caseId ? { caseId, caseRevision } : {}) }),
      });
      if (!request.signal.aborted) setState({ result });
    } catch (error) {
      if (!request.signal.aborted) setState({ error: error instanceof Error ? error.message : 'Case search unavailable.' });
    }
  }

  const result = state.result;
  const registration = result?.observation.procedure === 'Registration Reject';
  return <div className="max-h-56 shrink-0 overflow-auto border-b border-gray-200 px-4 py-2 text-xs text-gray-700">
    <button type="button" onClick={() => void search()} disabled={state.pending}
      className="inline-flex items-center gap-1.5 rounded border border-gray-300 px-2 py-1 font-medium hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-blue-500">
      <Search size={14} aria-hidden="true" />{state.pending ? 'Finding Cases…' : 'Find similar Cases'}
    </button>
    {state.error && <p role="alert" className="mt-1 text-red-700">{state.error}</p>}
    {result && <div className="mt-2 space-y-1" aria-live="polite">
      <p><FrameLink {...result.observation} />
        {' · '}{result.observation.procedure && `${result.observation.procedure} · `}
        {result.observation.procedure && result.observation.code ? `5GMM cause ${result.observation.code}` : conditions(result.observation)}
        {' · '}Sender {result.observation.sender}</p>
      {result.observation.origin && <p>Origin {result.observation.origin.sender}{' · '}
        {result.observation.origin.path
          ? <FrameLink frame={result.observation.origin.frame} path={result.observation.origin.path} />
          : `Frame ${result.observation.origin.frame}`}
        {result.observation.basis === 'same-run-evidence' && ' · Attached evidence'}</p>}
      {result.observation.reasonEvidence && <p>{result.observation.reasonEvidence.label}{' · '}
        <FrameLink {...result.observation.reasonEvidence} /></p>}
      {result.observation.precedingSecurityModeCommand && <p>Preceding Security Mode Command{' · '}
        <FrameLink {...result.observation.precedingSecurityModeCommand} /></p>}
      {result.state === 'insufficient' && <p>{registration
        ? 'Insufficient evidence to match the rejection reason. Check the AMF decision for this registration in the same run.'
        : 'Insufficient evidence. Error origin or call side is unknown.'}</p>}
      {result.state === 'no-matches' && <p>{registration ? 'No Cases match the verified rejection reason.' : 'No matching Cases.'}</p>}
      {result.matches.length > 0 && <ul className="divide-y divide-gray-200">
        {result.matches.map(match => <li key={`${match.visibility}:${match.id}`} className="break-words py-1">
          <a className="font-medium text-blue-700 underline" href={match.path} target="_blank" rel="noopener noreferrer">{match.title}</a>
          {' · '}{conditions(match.sharedConditions)} · Frame {match.frame}
        </li>)}
      </ul>}
    </div>}
  </div>;
}
