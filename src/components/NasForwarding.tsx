import { CornerDownRight } from 'lucide-react';
import type { MessageStep } from '../types/ie';
import type { NasForwardingPath } from '../utils/nasForwarding';
import { messagePresentation } from '../utils/messagePresentation';
import './nas-forwarding.css';

interface Props {
  step: MessageStep;
  path?: NasForwardingPath;
  numbers: Map<string, number>;
  onSelect: (id: string) => void;
}

export default function NasForwarding({ step, path, numbers, onSelect }: Props) {
  const presentation = messagePresentation(step, path?.messageName);
  if (!presentation.nas) return null;
  const name = presentation.nas.messageName;
  const hops = path?.hops ?? [step];
  return <section className="nas-forwarding" aria-label="NAS forwarding evidence">
    <div className="nas-forwarding-heading"><span>NAS</span><strong>{name}</strong></div>
    <nav className="nas-forwarding-hops" aria-label="Captured signaling carriers for this NAS PDU">
      {hops.map(hop => <button type="button" key={hop.id} aria-current={hop.id === step.id ? 'step' : undefined}
        aria-label={`View step ${numbers.get(hop.id)}: ${hop.protocol} ${hop.messageName}`}
        title={`${hop.source} → ${hop.target} · ${hop.messageName}`}
        onClick={() => onSelect(hop.id)}>
        <span className="nas-forwarding-protocol">{hop.protocol}</span>
        <span className="nas-forwarding-carrier">{messagePresentation(hop).diagramName}</span>
        <span className="nas-forwarding-step">{numbers.get(hop.id)}<CornerDownRight aria-hidden="true" /></span>
      </button>)}
    </nav>
  </section>;
}
