import { loadMessageDetail } from './dataLoader';
import type { MessageStep, GenericStep, TestStep } from '../types/ie';
import { DEFAULT_ROLE_PRIORITY } from './nodeLayout';

export type LabRunSummary = {
  id: string; procedure_id: string; title: string; captured_at: string;
  step_count: number; duration_seconds: number; source: string; detail_mode?: 'focused' | 'expanded';
  runtime_status?: string; runtime_label?: string; runtime_title?: string;
  flow_family?: string; coverage_status?: 'certified_packet' | 'observed_limited' | 'native_test_only' | string;
  evidence_grade?: string; evidence_boundary?: string; evidence_basis?: string;
  protocol_scope?: string[]; certified?: boolean;
  implementation_status?: string;
  implementation_layers?: Array<{ layer: string; status: string; evidence: string }>;
  include_sbi?: boolean;
  radio_message_count?: number; radio_source_summary?: string;
  mac_message_count?: number; mac_source_summary?: string;
  f1_message_count?: number; f1_source_summary?: string; f1_only?: boolean;
  lte_rrc_only?: boolean; lte_rrc_message_count?: number;
};
type RawMessage = Pick<MessageStep, 'id' | 'protocol' | 'messageName' | 'source' | 'target' | 'stepNumber' | 'procedureTitle' | 'capture' | 'from_role' | 'to_role'> & { type?: 'message'; messageId?: string };
type OperationType = 'generic' | 'action' | 'configuration' | 'wait';
type RawOperation = { [K in OperationType]: Omit<GenericStep, 'type' | 'children'> & {
  type: K;
  children?: GenericStep['children'];
} }[OperationType];
type RawStep = RawMessage | RawOperation;
export type LabRun = LabRunSummary & { steps: TestStep[]; include_sbi: boolean; pcap_url: string };

export function runIncludesSbi(run: LabRunSummary | undefined, selected: boolean, userChanged: boolean): boolean {
  // Browsing a saved run must reproduce the evidence that was recorded.  The
  // optional capture controls can override this only after the user changes
  // them explicitly; otherwise both certified and runtime records retain
  // their original SBI projection.
  return !userChanged && typeof run?.include_sbi === 'boolean' ? run.include_sbi : selected;
}

export async function labJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(error.message || 'HTTP ' + response.status);
  }
  return response.json() as Promise<T>;
}

export async function loadLabRun(id: string, includeSbi = true, detailMode: 'focused' | 'expanded' = 'focused', evidence: 'packets' | 'radio' | 'mac' | 'f1' | 'lte-rrc' = 'packets'): Promise<LabRun> {
  const raw = await labJson<LabRunSummary & { steps: RawStep[]; include_sbi: boolean; pcap_url: string }>(
    '/api/lab/runs/' + encodeURIComponent(id) + (evidence !== 'packets' ? '/' + evidence : '?include_sbi=' + (includeSbi ? '1' : '0') + '&detail=' + detailMode),
  );
  const loadedSteps = await Promise.all(raw.steps.map(async (step): Promise<TestStep> => {
    if (step.type === 'generic' || step.type === 'action' || step.type === 'configuration' || step.type === 'wait') {
      const kind = step.type === 'generic' ? undefined : step.type;
      return {
        ...step,
        type: 'generic',
        children: step.children || [],
        ...(kind ? { operation: { kind, provenance: 'scenario', ...step.operation } } : {}),
        procedureInstanceId: 'lab-' + id,
      };
    }
    // Standard definitions stay intact; real fields are carried separately as evidence.
    const standard = step.messageId ? await loadMessageDetail(step.messageId) : null;
    const source = standard?.source || step.source;
    const target = standard?.target || step.target;
    return {
      ...standard,
      ...step,
      source,
      target,
      from_role: step.from_role || standard?.from_role,
      to_role: step.to_role || standard?.to_role,
      type: 'message',
      direction: step.protocol === 'F1AP' ? (source === 'DU' ? 'uplink' : 'downlink') : step.protocol === 'RRC' ? (source === 'UE' ? 'uplink' : 'downlink') : source === 'UE' || source === 'gNB' ? 'uplink' : 'downlink',
      mandatoryIEs: standard?.mandatoryIEs || [],
      optionalIEs: standard?.optionalIEs || [],
      isEnabled: true,
      ieLoadState: 'ready',
      summary: standard?.summary,
      description: standard?.description || standard?.comment,
      procedureInstanceId: 'lab-' + id,
    };
  }));

  // Keep the diagram on standard node roles while retaining wire addresses in capture evidence.
  const pfcpRolesByIp = new Map<string, Set<string>>();
  const addPfcpRole = (ip: string | undefined, role: string | undefined) => {
    if (!ip || !role || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(role) || role.includes(':')) return;
    const roles = pfcpRolesByIp.get(ip) || new Set<string>();
    roles.add(role);
    pfcpRolesByIp.set(ip, roles);
  };
  loadedSteps.forEach(step => {
    if (step.type !== 'message' || step.protocol !== 'PFCP' || !step.capture) return;
    addPfcpRole(step.capture.srcIp, step.source);
    addPfcpRole(step.capture.dstIp, step.target);
  });
  const preferredPfcpRole = (ip: string | undefined, fallback: string) => {
    const roles = [...(ip ? pfcpRolesByIp.get(ip) || [] : [])];
    roles.sort((a, b) => {
      const rankA = DEFAULT_ROLE_PRIORITY.indexOf(a);
      const rankB = DEFAULT_ROLE_PRIORITY.indexOf(b);
      return (rankA < 0 ? Number.MAX_SAFE_INTEGER : rankA) - (rankB < 0 ? Number.MAX_SAFE_INTEGER : rankB) || a.localeCompare(b);
    });
    return roles[0] || fallback;
  };
  const has5gContext = raw.protocol_scope?.includes('NAS-5GS') && raw.protocol_scope.includes('NGAP');
  const steps = loadedSteps.map(step => {
    if (step.type !== 'message' || step.protocol !== 'PFCP' || !step.capture) return step;
    return {
      ...step,
      source: preferredPfcpRole(step.capture.srcIp, step.source),
      target: preferredPfcpRole(step.capture.dstIp, step.target),
    };
  }).map(step => {
    if (step.type !== 'message' || step.protocol !== 'GTP-U' || !step.capture || !has5gContext) return step;
    const sourceIsUpf = preferredPfcpRole(step.capture.srcIp, '') === 'UPF';
    const targetIsUpf = preferredPfcpRole(step.capture.dstIp, '') === 'UPF';
    if (!sourceIsUpf && !targetIsUpf) return step;
    return {
      ...step,
      source: sourceIsUpf ? 'UPF' : preferredPfcpRole(step.capture.srcIp, 'gNB'),
      target: targetIsUpf ? 'UPF' : preferredPfcpRole(step.capture.dstIp, 'gNB'),
    };
  });
  return { ...raw, steps };
}
