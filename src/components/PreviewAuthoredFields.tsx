import type { MessageStep } from '../types/ie';
import { resolveSpecReference } from '../utils/markdown';
import IERenderer from './ie-renderer/IERenderer';

export default function PreviewAuthoredFields({ step, identity, onOpenSpec }: {
  step: MessageStep;
  identity: string;
  onOpenSpec: (url: string) => void;
}) {
  const reference = resolveSpecReference(step.primary_ref);
  return <div className="p-2">
    {step.mandatoryIEs?.length > 0 && <div className="mb-4">
      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-2 px-2">Mandatory IEs</div>
      <IERenderer key={identity + '-mandatory-reference'} data={step.mandatoryIEs} animateChanges readOnly specReference={reference} onOpenSpec={onOpenSpec} />
    </div>}
    {step.optionalIEs?.length > 0 && <div>
      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-2 px-2">Optional IEs</div>
      <IERenderer key={identity + '-optional-reference'} data={step.optionalIEs} animateChanges readOnly specReference={reference} onOpenSpec={onOpenSpec} />
    </div>}
  </div>;
}
