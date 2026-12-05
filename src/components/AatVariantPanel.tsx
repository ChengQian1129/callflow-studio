export interface AatRecordedVariant {
  id: string; label: string; capture_id: string; run_id: string;
  conditions: { discovery_owner: 'scp' | 'consumer'; business_routing: string; nrf_management_routing: string; initial_nf_state: string; pfcp_peer_state?: string };
}
interface ReuseEvidence {
  capture_id: string; first_query_frames: number[]; first_response_frames: number[];
  later_request_id: string; later_request_frames: number[]; forwarded_frames: number[];
  selected_endpoint: string; target_apiroot: string | null; validity_seconds: number; age_seconds: number;
}
export interface AatVariantCatalog {
  source_object_id: string; baseline_id: string; scope: string; variants: AatRecordedVariant[];
}
export interface AatVariantComparison {
  rows: Array<{ requester: string; service: string; runs: { baseline: ReuseEvidence; consumer: ReuseEvidence } }>;
}
interface RoutingExchange {
  request_id: string; response_id: string; source: string; target: string;
  request_frames: number[]; response_frames: number[]; method: string; path: string; status: string;
}
export interface AatRoutingComparison {
  runs: Record<string, { capture_id: string; run_id: string; discovery_count: number; decoded_message_count: number;
    initial_nf_state: string; discovery_scope?: 'prior-session' | 'selected-case';
    routing_family?: 'delegated-management'; comparison_partner_id?: string;
    management: Array<RoutingExchange & { nf_type: string }>; discovery: RoutingExchange; business: RoutingExchange[] }>;
}

export interface AatKnowledgeComparison {
  cold_variant_id: string; history_variant_id: string; cold_capture_id: string; history_capture_id: string;
  cold_discoveries: number; history_discoveries: number;
  rows: Array<{ requester: string; target_nf: string; service: string; nf_instance_id: string;
    prior_query_id: string; prior_query_frames: number[]; prior_response_id: string; prior_response_frames: number[];
    actual_request_id: string; actual_request_frames: number[]; producer_request_id: string; producer_request_frames: number[];
    endpoint: string; age_seconds: number; validity_seconds: number; profile_holder: string;
    consumer_producer_response_id?: string; consumer_producer_response_frames?: number[] }>;
  repeated_prior_queries: Array<{ requester: string; target_nf: string; service: string; consumer_request_id: string;
    discovery_request_id: string; discovery_frames: number[] }>;
}

export interface AatSessionComparison {
  cold_variant_id: string; history_variant_id: string; history_capture_id: string;
  cold_discoveries: number; history_discoveries: number;
  allocated_ue_addresses: { cold: string; history: string };
  reuse_rows: Array<{ requester: string; target_nf: string; service: string; endpoint: string;
    prior_response_id: string; prior_response_frames: number[]; actual_request_id: string;
    actual_request_frames: number[]; producer_request_id: string; producer_request_frames: number[];
    age_seconds: number; validity_seconds: number; omitted_discovery_count?: number;
    target_origin?: { field: string; value: string; request_id: string; request_frames: number[];
      response_id: string; response_frames: number[]; supi: string; pdu_session_id: number };
    consumer_producer_response_id?: string; consumer_producer_response_frames?: number[] }>;
  repeated_prior_queries?: AatKnowledgeComparison['repeated_prior_queries'];
  implementation_diagnostic?: {
    capture_id: string; run_id: string; pcap_sha256: string; loaded_process_count: number;
    source_control_plane_steps: number; source_user_plane_steps: number;
    rows: Array<{requester: string; target_nf: string; service: string; producer_id: string;
      prior_consumer_response_id: string; consumer_request_id: string; discovery_request_id: string;
      discovery_response_id: string; forwarded_request_id: string; consumer_response_id: string;
      log_evidence: Record<string,{line: string; line_number: number; owner_id?: string}>}>;
  };
  owner_lifecycle?: {
    resource_boundaries: Array<{ owner: string; old_resource: string; new_resource: string;
      delete_request: string; delete_response: string; new_create_request: string; new_create_response: string;
      demands: Array<{ id: string; frames: number[]; path: string }> }>;
    smf_session_log_boundary: { owner: string; pid: string; old_create: string; new_create: string;
      old_removed_log: { line: string }; empty_session_pool_log: { line: string };
      new_session_added_log: { line: string }; demands: Array<{ id: string; frames: number[]; path: string }> };
  };
  nssf_branch: { prior_response_id: string; actual_request_id: string; decision_lines: string[]; consumer_producer_response_id?: string };
}

export default function AatVariantPanel({ catalog, comparison, routing, knowledge, sessions, selected, loading, error, onSelect }: {
  catalog: AatVariantCatalog | null; comparison: AatVariantComparison | null; routing: AatRoutingComparison | null;
  knowledge?: Record<string, AatKnowledgeComparison> | null;
  sessions?: Record<string, AatSessionComparison> | null;
  selected: string; loading: boolean; error: string | null; onSelect: (id: string) => void;
}) {
  if (!catalog && !error) return null;
  const variant = catalog?.variants.find(v => v.id === selected);
  const routeEvidence = routing?.runs[selected];
  const delegatedRoute = routeEvidence?.routing_family === 'delegated-management';
  const pathCount = new Set(catalog?.variants.map(v => JSON.stringify([v.conditions.discovery_owner, v.conditions.business_routing, v.conditions.nrf_management_routing]))).size;
  const combinationCount = new Set(catalog?.variants.map(v => JSON.stringify([v.conditions.discovery_owner, v.conditions.business_routing, v.conditions.nrf_management_routing, v.conditions.initial_nf_state]))).size;
  const originalComparison = selected === 'delegated-discovery' || selected === 'consumer-discovery';
  const historyEvidence = knowledge?.[selected];
  const sessionEvidence = sessions?.[selected];
  const diagnostic = sessionEvidence?.implementation_diagnostic;
  const coldControl = catalog?.variants.find(v => v.id === historyEvidence?.cold_variant_id);
  const rawLink = (capture: string, id: string) => `/api/lab/captures/${encodeURIComponent(capture)}/messages/${encodeURIComponent(id)}`;
  return <div className="mb-2 shrink-0 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
    {error && <p role="alert" className="mb-2 text-red-800">Condition captures unavailable: {error}</p>}
    {catalog && <>
      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-2 font-medium">Condition
          <select aria-label="Verified network condition" value={selected} disabled={loading} onChange={event => onSelect(event.target.value)} className="max-w-full rounded border border-slate-300 bg-white px-2 py-1 font-normal">
            {!selected && <option value="">Select a verified capture</option>}
            {catalog.variants.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
          </select>
        </label>
        {variant && <span className="text-slate-600">Business · {variant.conditions.business_routing === 'direct' ? 'direct' : 'SCP'} · NRF · {variant.conditions.nrf_management_routing === 'direct' ? 'direct' : 'SCP'} · History · {variant.conditions.initial_nf_state === 'prior-session' ? 'session' : variant.conditions.initial_nf_state === 'prior-registration' ? 'registration' : 'fresh'}</span>}
        <span>{loading ? 'Checking captures…' : `${catalog.variants.length} runs · cold controls`}</span>
      </div>
      <details className="mt-2 max-h-64 overflow-auto">
        <summary className="cursor-pointer font-medium">Condition coverage and constraints</summary>
        <p className="mt-2">{pathCount} paths · {combinationCount} history combinations · matched cold controls</p>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <caption className="sr-only">Conditions, decisions, and signaling effects for the current case</caption>
            <thead><tr className="border-b border-slate-300"><th className="p-2">Condition</th><th className="p-2">Decision and signaling effect</th><th className="p-2">Verified scope and dependencies</th></tr></thead>
            <tbody>
              <tr className="border-b border-slate-200"><th scope="row" className="p-2 align-top font-medium">Discovery owner</th><td className="p-2 align-top">Consumer or SCP queries NRF when no valid target is known.</td><td className="p-2 align-top">Instance ID, service profile, and validity checked.</td></tr>
              <tr className="border-b border-slate-200"><th scope="row" className="p-2 align-top font-medium">Business and management routing</th><td className="p-2 align-top">Business routing controls producer traffic; management routing controls NRF registration.</td><td className="p-2 align-top">D: SCP for both. C: consumer discovery, SCP management/business. C-M: direct management, SCP business. B-M: both direct. Removing the SCP client also removes delegated management.</td></tr>
              <tr className="border-b border-slate-200"><th scope="row" className="p-2 align-top font-medium">Delegated discovery, direct management</th><td className="p-2 align-top">D-M keeps discovery/business via SCP and NRF management direct.</td><td className="p-2 align-top">Full configuration verified (`nfm=no`, `disc=yes`).</td></tr>
              <tr className="border-b border-slate-200"><th scope="row" className="p-2 align-top font-medium">Prior session history</th><td className="p-2 align-top">Retained targets may reduce discovery; a known SMF may let AMF skip NSSF.</td><td className="p-2 align-top">Fresh SBI, prior registration, or prior session. Each capture repeats the source case.</td></tr>
              <tr><th scope="row" className="p-2 align-top font-medium">Display controls</th><td className="p-2 align-top">Fold SCP relays or expand decoded layers.</td><td className="p-2 align-top">Same capture and endpoints; folding does not change the physical route.</td></tr>
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-slate-600">Coverage: registration, configuration update, PDU session, release, deregistration · Security and parameter variants excluded · Product/IE equivalence unverified</p>
      </details>
      {variant && <details className="mt-2 max-h-64 overflow-auto">
        <summary className="cursor-pointer font-medium">Discovery behavior and evidence</summary>
        <details className="mt-2"><summary className="cursor-pointer">Standards and implementation</summary>
        <p className="mt-2">Scope: {catalog.scope}</p>
        <p className="mt-2">TS 23.501 V18.9.0 §6.3.1 and Annex E separate discovery ownership from business routing.</p>
        <p className="mt-2">Implementation: known targets are reused while valid; otherwise the configured discovery owner queries NRF. Business and management routes follow separate settings. Sources: `lib/sbi/path.c`, `lib/sbi/nnrf-handler.c`; configuration and ExecStart verified.</p>
        </details>
        {variant.conditions.pfcp_peer_state && <p className="mt-2">UPF is reset before the new SMF starts to avoid stale PFCP transactions. The same UPF process is used for prior history and the selected case. The cold control uses the same reset boundary.</p>}
        {sessionEvidence && <div className="mt-2 border-t border-slate-200 pt-2">
          <p className="font-medium">Known targets after a prior session</p>
          <p className="mt-1">Compared with “{catalog.variants.find(v => v.id === sessionEvidence.cold_variant_id)?.label}”, discovery changed from {sessionEvidence.cold_discoveries} to {sessionEvidence.history_discoveries}. {sessionEvidence.reuse_rows.reduce((sum,row) => sum + (row.omitted_discovery_count ?? 1),0)} requests reused known service targets; NSSF was also skipped because that service was not called. These are separate causes.</p>
          {variant.conditions.discovery_owner === 'scp' && <p className="mt-1">This run uses delegated discovery: consumers provide target-nf-instance-id and SCP reuses a valid profile/service client. Most IDs came from Producer-Id in earlier business responses; SMF→AMF uses servingNfId from this Create SM Context request. The table links that evidence. Consumers do not hold the full NRF profile. Sources: lib/sbi/path.c, src/scp/sbi-path.c, src/smf/nsmf-handler.c, and src/smf/sbi-path.c.</p>}
          <p className="mt-1">Prior sequence: register, secure, and confirm configuration update → establish and fully release a PDU session → deregister and release the connection → restart the UE and run the full source case. NAS, N4 SEID, release, and UE context were checked in both runs. Prior messages are excluded from the source-case flow.</p>
          <p className="mt-1">TS 23.501 §5.15.5.3 allows on-demand NSSF assistance with NRF selection. Before the first session request, this AMF checks for a known SMF by slice, DNN, and TAI. It found a match and sent Create SM Context while NSSF remained running. Sources: src/amf/gmm-handler.c:1438–1635 and lib/sbi/context.c.</p>
          <details className="mt-2"><summary className="cursor-pointer">AMF selection branch and source evidence</summary>
            <pre className="mt-1 whitespace-pre-wrap break-all text-[10px]">{sessionEvidence.nssf_branch.decision_lines.join('\n')}</pre>
            <a className="mr-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,sessionEvidence.nssf_branch.prior_response_id)} target="_blank" rel="noreferrer">Prior NRF SMF profile</a>
            <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,sessionEvidence.nssf_branch.actual_request_id)} target="_blank" rel="noreferrer">Current AMF session request</a>
            {sessionEvidence.nssf_branch.consumer_producer_response_id && <a className="ml-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,sessionEvidence.nssf_branch.consumer_producer_response_id)} target="_blank" rel="noreferrer">Prior SMF Producer-Id</a>}
          </details>
          {sessionEvidence.reuse_rows.map(row => <details key={`${row.requester}-${row.service}`} className="mt-2 border-t border-slate-200 pt-2">
            <summary className="cursor-pointer">{row.requester} → {row.target_nf} · {row.service}: reused valid target</summary>
            <p>Prior NRF response frame {row.prior_response_frames.join(', ')}; current request frame {row.actual_request_frames.join(', ')}, producer frame {row.producer_request_frames.join(', ')}; target {row.endpoint}; age {row.age_seconds.toFixed(3)} s / validity {row.validity_seconds} s.</p>
            {row.omitted_discovery_count && <p>{row.omitted_discovery_count} fewer discovery request(s) than the cold control; {row.target_origin ? 'the current request uses the AMF instance ID from session establishment.' : `Producer-Id came from response frame ${row.consumer_producer_response_frames?.join(', ')} and is reused by the current request.`}</p>}
            {row.target_origin && <div className="my-1 rounded border border-slate-200 bg-white p-2">
              <p>Target ID source: {row.target_origin.field}={row.target_origin.value} in Create SM Context (SMF request frame {row.target_origin.request_frames.join(', ')}, 201 response frame {row.target_origin.response_frames.join(', ')}). SMF forwards it as target-nf-instance-id; SCP reuses the previously discovered AMF endpoint.</p>
              <a className="mr-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.target_origin.request_id)} target="_blank" rel="noreferrer">Current servingNfId field</a>
              <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.target_origin.response_id)} target="_blank" rel="noreferrer">Current session response</a>
            </div>}
            <a className="mr-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.prior_response_id)} target="_blank" rel="noreferrer">Prior NRF response</a>
            <a className="mr-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.actual_request_id)} target="_blank" rel="noreferrer">Current request fields</a>
            <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.producer_request_id)} target="_blank" rel="noreferrer">Request received by producer</a>
            {row.consumer_producer_response_id && <a className="ml-3 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.consumer_producer_response_id)} target="_blank" rel="noreferrer">Prior Producer-Id</a>}
          </details>)}
          {!!sessionEvidence.repeated_prior_queries?.length && <div className="mt-2">
            <p className="font-medium">Rediscovered despite prior access</p>
            <p>{sessionEvidence.repeated_prior_queries.length} requests lacked a known instance ID or target endpoint, so SCP queried NRF. This shows the selection inputs and branch for these requests; deeper object-lifecycle causes are not inferred here.</p>
            {diagnostic && <details className="mt-2 rounded border border-slate-200 bg-white p-2">
              <summary className="cursor-pointer font-medium">Separate diagnostic: repeated discovery</summary>
              <p className="mt-1">Additional target-selection logs show: old object frees its service slot → new object has no slot → retained NF instance has no matching service profile → request has no target → SCP queries NRF → business request is forwarded and Producer-Id is learned again.</p>
              <p className="mt-1">This separate run used the same network conditions and an instrumented build. It supports an explanation of the local implementation; it does not establish the main capture's memory state or Ericsson internals. Main capture: {sessionEvidence.history_capture_id}. Diagnostic messages are excluded.</p>
              <p className="mt-1 break-all">Diagnostic run {diagnostic.run_id} · capture {diagnostic.capture_id} · SHA-256 {diagnostic.pcap_sha256}</p>
              <p>Loaded code was checked across {diagnostic.loaded_process_count} SBI processes before and after the history and case. The diagnostic also checked {diagnostic.source_control_plane_steps} source control-plane steps and {diagnostic.source_user_plane_steps} user-plane steps. Conclusions apply only to the listed requests; a slot miss does not imply every request must discover.</p>
              {diagnostic.rows.map(row => <details key={row.consumer_request_id} className="mt-2 border-t border-slate-100 pt-2">
                <summary className="cursor-pointer">{row.requester} → {row.target_nf} · {row.service} · diagnostic request {row.consumer_request_id}</summary>
                <p>Old object {row.log_evidence.old_slot.owner_id} ended. The new object's service slot {row.log_evidence.new_slot.owner_id} missed; the retained NF instance had no services and the matching branch rejected it. Returned Producer-Id: <span className="break-all">{row.producer_id}</span>.</p>
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                  {([['Prior business response','prior_consumer_response_id'],['Current request fields','consumer_request_id'],
                    ['NRF query','discovery_request_id'],['NRF response','discovery_response_id'],
                    ['Forwarded to producer','forwarded_request_id'],['Current business response','consumer_response_id']] as const).map(([label,key]) =>
                    <a key={key} className="text-blue-700 underline" href={rawLink(diagnostic.capture_id,row[key])} target="_blank" rel="noreferrer">Diagnostic: {label}</a>)}
                </p>
                <details className="mt-1"><summary className="cursor-pointer">Source selection logs</summary>
                  <p>Logs are correlated by process, service, and a bounded time window, then checked against object, transaction, and capture order. Packet data does not contain an in-memory transaction ID.</p>
                  {Object.entries(row.log_evidence).sort((a,b) => a[1].line_number-b[1].line_number).map(([kind,event]) => <pre key={kind} className="mt-1 whitespace-pre-wrap break-all text-[11px]">{kind} · line {event.line_number}{'\n'}{event.line}</pre>)}
                </details>
              </details>)}
            </details>}
            {sessionEvidence.owner_lifecycle && <details className="mt-2 rounded border border-slate-200 bg-white p-2">
              <summary className="cursor-pointer font-medium">Prior and current resources</summary>
              <p className="mt-1">Prior resources ended and new ones were created for this run. These records establish the lifecycle for the listed requests; resource boundaries alone do not prove that in-memory target selection was cleared.</p>
              {sessionEvidence.owner_lifecycle.resource_boundaries.map(owner => <div key={owner.owner} className="mt-2 border-t border-slate-100 pt-2">
                <p className="font-medium">{owner.owner}</p>
                <p className="break-all">Prior: {owner.old_resource} → current: {owner.new_resource}</p>
                <p className="flex flex-wrap gap-x-3">
                  <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, owner.delete_request)} target="_blank" rel="noreferrer">Prior delete request</a>
                  <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, owner.delete_response)} target="_blank" rel="noreferrer">Delete success 204</a>
                  <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, owner.new_create_request)} target="_blank" rel="noreferrer">Current create request</a>
                  <a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, owner.new_create_response)} target="_blank" rel="noreferrer">Create success 201 / Location</a>
                </p>
                {owner.demands.map(demand => <p key={demand.id} className="break-all"><a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, demand.id)} target="_blank" rel="noreferrer">Request frame {demand.frames.join(', ')}</a> · {demand.path}</p>)}
              </div>)}
              <div className="mt-2 border-t border-slate-100 pt-2">
                <p className="font-medium">SMF session · process PID {sessionEvidence.owner_lifecycle.smf_session_log_boundary.pid}</p>
                <p>The prior and current SM contexts differ. Logs from the same process show the old session removed, the session count reaching zero, and the new session created.</p>
                <p className="flex flex-wrap gap-x-3">{(['old_create', 'new_create'] as const).map((key, i) => <a key={key} className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, sessionEvidence.owner_lifecycle!.smf_session_log_boundary[key])} target="_blank" rel="noreferrer">{i ? 'Current SM context creation' : 'Prior SM context creation'}</a>)}</p>
                <pre className="mt-1 whitespace-pre-wrap break-all text-[11px]">{[sessionEvidence.owner_lifecycle.smf_session_log_boundary.old_removed_log.line, sessionEvidence.owner_lifecycle.smf_session_log_boundary.empty_session_pool_log.line, sessionEvidence.owner_lifecycle.smf_session_log_boundary.new_session_added_log.line].join('\n')}</pre>
                {sessionEvidence.owner_lifecycle.smf_session_log_boundary.demands.map(demand => <p key={demand.id} className="break-all"><a className="text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id, demand.id)} target="_blank" rel="noreferrer">Request frame {demand.frames.join(', ')}</a> · {demand.path}</p>)}
                <p className="mt-1">Log timestamps bound the lifecycle window; they do not establish microsecond-level allocation or packet order.</p>
              </div>
            </details>}
            {sessionEvidence.repeated_prior_queries.map(row => <p key={row.discovery_request_id} className="mt-1">{row.requester} → {row.target_nf} · {row.service}, query frame {row.discovery_frames.join(', ')}.
              <a className="ml-2 text-blue-700 underline" href={rawLink(sessionEvidence.history_capture_id,row.consumer_request_id)} target="_blank" rel="noreferrer">Current discovery criteria</a></p>)}
          </div>}
          <p className="mt-2">Scope: short-interval session history with unexpired profiles, not an arbitrary warm cache. UE address allocation changed from {sessionEvidence.allocated_ue_addresses.cold} to {sessionEvidence.allocated_ue_addresses.history}. NAS/N4 was checked in both runs; slice/DNN/TAI were held constant. Untested discovery modes and histories are not covered.</p>
          <button type="button" className="mt-2 rounded border border-slate-300 bg-white px-2 py-1" disabled={loading} onClick={() => onSelect(sessionEvidence.cold_variant_id)}>View matched cold control</button>
        </div>}
        {historyEvidence && <div className="mt-2 border-t border-slate-200 pt-2">
          <p className="font-medium">Discovery after prior registration</p>
          <p className="mt-1">Compared with “{coldControl?.label}”, discovery changed from {historyEvidence.cold_discoveries} to {historyEvidence.history_discoveries}, omitting {historyEvidence.rows.length} requests. Both runs completed the full case. Prior registration remains in the same source PCAP but outside the flow below.</p>
          <p className="mt-1">Prior sequence: register, secure, and confirm configuration update → deregister and release the connection → restart the UE process and run the full source case. Core-network processes remain running. This history may retain UE objects; it is not a universal warm-cache switch.</p>
          <p className="mt-1">Decision rule: {variant.conditions.discovery_owner === 'scp'
            ? 'The consumer reuses Producer-Id from a prior business response as target-nf-instance-id. SCP forwards to a valid service client for that instance without querying NRF again. SCP holds the full profile. Sources: lib/sbi/path.c:138–155, 415–427 and src/scp/sbi-path.c:390–408.'
            : 'The consumer reuses a retained NF/service target when the prior NRF profile is still valid and matches the request. Business traffic uses Target-apiRoot via SCP when configured, or connects directly otherwise. Sources: lib/sbi/path.c:338–357 and lib/sbi/nnrf-handler.c:1403–1505.'}</p>
          {historyEvidence.rows.map(row => <details key={`${row.requester}-${row.service}`} className="mt-2 border-t border-slate-200 pt-2">
            <summary className="cursor-pointer">{row.requester} → {row.target_nf} · {row.service}: query reused</summary>
            <p className="mt-1">Prior NRF query frames {row.prior_query_frames.join(', ')} → response frames {row.prior_response_frames.join(', ')}; profile holder {row.profile_holder}, instance {row.nf_instance_id}, endpoint {row.endpoint}.</p>
            <p>Current first request frames {row.actual_request_frames.join(', ')} → producer frames {row.producer_request_frames.join(', ')}; age {row.age_seconds.toFixed(3)} s / NRF validity {row.validity_seconds} s. No new query occurred in between.</p>
            {row.consumer_producer_response_frames && <p>Producer-Id was learned at business response frame(s) {row.consumer_producer_response_frames.join(', ')}; the current request selects the same producer using target-nf-instance-id.</p>}
            <div className="mt-1 flex flex-wrap gap-3">
              <a className="text-blue-700 underline" href={rawLink(historyEvidence.history_capture_id,row.prior_response_id)} target="_blank" rel="noreferrer">Prior NRF response</a>
              {row.consumer_producer_response_id && <a className="text-blue-700 underline" href={rawLink(historyEvidence.history_capture_id,row.consumer_producer_response_id)} target="_blank" rel="noreferrer">Prior Producer-Id</a>}
              <a className="text-blue-700 underline" href={rawLink(historyEvidence.history_capture_id,row.actual_request_id)} target="_blank" rel="noreferrer">Current request fields</a>
              <a className="text-blue-700 underline" href={rawLink(historyEvidence.history_capture_id,row.producer_request_id)} target="_blank" rel="noreferrer">Message received by producer</a>
            </div>
          </details>)}
          {!!historyEvidence.repeated_prior_queries.length && <div className="mt-2">
            <p className="font-medium">Rediscovered after prior access</p>
            <p>SCP reuses a target when the consumer supplies a known instance ID or endpoint. These requests supplied neither, so SCP queried NRF again. A previously seen profile alone does not guarantee reuse.</p>
            {historyEvidence.repeated_prior_queries.map(row => <p key={`${row.requester}-${row.service}`} className="mt-1">{row.requester} → {row.target_nf} · {row.service}, new query frames {row.discovery_frames.join(', ')}.
              <a className="ml-2 text-blue-700 underline" href={rawLink(historyEvidence.history_capture_id,row.consumer_request_id)} target="_blank" rel="noreferrer">Current discovery criteria</a></p>)}
          </div>}
          <button type="button" className="mt-2 rounded border border-slate-300 bg-white px-2 py-1" disabled={loading} onClick={() => onSelect(historyEvidence.cold_variant_id)}>View matched cold control</button>
        </div>}
        {originalComparison && <p className="mt-2">C/D comparison: 16 discovery requests in the baseline and 14 in the consumer-led run. The difference is UDM and PCF reusing previously discovered UDR targets. The table links NRF responses, validity, request headers, and forwarding. This result is specific to these runs.</p>}
        {originalComparison && comparison?.rows.map(row => {
          const evidence = row.runs[variant.conditions.discovery_owner === 'consumer' ? 'consumer' : 'baseline'];
          return <div key={row.requester} className="mt-2 border-t border-slate-200 pt-2">
            <p className="font-medium">{row.requester} → UDR · {row.service}</p>
            <p>First NRF query frame(s) {evidence.first_query_frames.join(', ')} → response frame(s) {evidence.first_response_frames.join(', ')}; later business frame(s) {evidence.later_request_frames.join(', ')} → SCP forwarding frame(s) {evidence.forwarded_frames.join(', ')}.</p>
            <p>{evidence.target_apiroot ? `Request carried Target-apiRoot=${evidence.target_apiroot}; no new UDM/PCF query to nudr-dr occurred, and the target remained ${evidence.selected_endpoint}.` : `Request had no Target-apiRoot and carried UDR discovery criteria, triggering SCP to query NRF again and forward to ${evidence.selected_endpoint}.`}</p>
            <p>Age {evidence.age_seconds.toFixed(3)} s / NRF validity {evidence.validity_seconds} s. <a className="ml-2 text-blue-700 underline" target="_blank" rel="noreferrer" href={`/api/lab/captures/${encodeURIComponent(evidence.capture_id)}/messages/${encodeURIComponent(evidence.later_request_id)}`}>View decoded request</a></p>
          </div>;
        })}
        {routeEvidence && delegatedRoute && <div className="mt-2 border-t border-slate-200 pt-2">
          <p className="font-medium">Delegated discovery management route · D / D-M</p>
          <p className="mt-1">D: consumers register with NRF via SCP. D-M: consumers register directly with NRF, while business discovery and forwarding remain delegated to SCP. Local nfm/disc rules separately control management routing and discovery ownership. Sources: NRF-send and business-discovery branches in lib/sbi/path.c.</p>
          <p className="mt-1">D uses an SCP client and default delegated rules. D-M adds an NRF client and sets nfm=no, disc=yes, scp.next=no. The full configuration was checked across eight consumers; this is not a one-value YAML change. Startup duration is not treated as a management-routing effect.</p>
          <p className="mt-1">Under the same {routeEvidence.initial_nf_state === 'prior-session' ? 'prior-session' : routeEvidence.initial_nf_state === 'prior-registration' ? 'prior-registration' : 'fresh-process'} contract, D and D-M independently showed the same {routeEvidence.discovery_count} current discovery requests and service set. Reused targets were checked individually. Direct management did not make consumers own business discovery. Each capture retains required source-case messages; counts are specific to these runs.</p>
          <details className="mt-2"><summary className="cursor-pointer">Startup registration · {routeEvidence.management.length} consumers · {variant.conditions.nrf_management_routing === 'direct' ? 'consumer → NRF' : 'SCP → NRF'}</summary>
            {routeEvidence.management.map(reg => <p key={reg.nf_type} className="mt-1">{reg.nf_type}: {reg.source} → NRF frames {reg.request_frames.join(', ')}; NRF → {reg.source} frames {reg.response_frames.join(', ')} (HTTP {reg.status}).
              <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, reg.request_id)} target="_blank" rel="noreferrer">Registration request</a>
              <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, reg.response_id)} target="_blank" rel="noreferrer">Registration response and profile</a></p>)}
          </details>
          <p className="mt-2">{routeEvidence.discovery_scope === 'prior-session' ? 'This discovery belongs to the prior session in the same capture; the current AMF → SMF request reuses that target.' : 'Current AMF → SMF request triggered this discovery.'} Physical route: {routeEvidence.discovery.source} → NRF request frames {routeEvidence.discovery.request_frames.join(', ')}, NRF → {routeEvidence.discovery.source} response frames {routeEvidence.discovery.response_frames.join(', ')}.
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, routeEvidence.discovery.request_id)} target="_blank" rel="noreferrer">Discovery request</a>
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, routeEvidence.discovery.response_id)} target="_blank" rel="noreferrer">Discovery response</a></p>
          <p className="mt-1">Business legs below show the physical capture. New discovery occurs after the consumer request and before SCP forwarding. The diagram's SCP control changes only the logical view.</p>
          {routeEvidence.business.map(leg => <p key={leg.request_id} className="mt-1">{leg.source} → {leg.target} request frames {leg.request_frames.join(', ')}; response frames {leg.response_frames.join(', ')} (HTTP {leg.status}).
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, leg.request_id)} target="_blank" rel="noreferrer">Business request</a>
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, leg.response_id)} target="_blank" rel="noreferrer">Business response</a></p>)}
          <p className="mt-2">Both runs reset UPF before history and retained core-network and UPF processes through the selected case. Profile age, concurrency, and object state are capture-specific; the separate diagnostic does not prove the main capture's memory state.</p>
          {routeEvidence.comparison_partner_id && <button type="button" className="mt-2 rounded border border-slate-300 bg-white px-2 py-1" disabled={loading} onClick={() => onSelect(routeEvidence.comparison_partner_id!)}>View management-route control with same history</button>}
        </div>}
        {routeEvidence && !delegatedRoute && <div className="mt-2 border-t border-slate-200 pt-2">
          <p className="font-medium">Route comparison and capture evidence</p>
          <p className="mt-1">C → C-M changes NRF management routing while business remains via SCP. C-M → B-M keeps consumer discovery and direct management, then removes the business SCP client. Because removing that client also prevents delegated management in this implementation, management and business effects are compared separately.</p>
          <p className="mt-1">{routeEvidence.initial_nf_state === 'prior-session' ? 'Under the same prior-session contract, all three runs observed 0 current discoveries and replayed the same 13 target-reuse and known-SMF branches, with matched UPF-reset cold controls.' : routeEvidence.initial_nf_state === 'prior-registration' ? 'Under the same prior-registration contract, all three runs observed the same 7 consumer/target/service discoveries; each also verified 7 target reuses against its cold control.' : 'With fresh SBI processes, all three runs observed the same 14 consumer/target/service discoveries.'} Routing changes did not change the observed service set. This capture contains {routeEvidence.discovery_count} discovery requests and {routeEvidence.decoded_message_count} selected decoded messages. Async interleaving and background counts are not treated as condition effects.</p>
          <p className="mt-1">{routeEvidence.discovery_scope === 'prior-session' ? 'The current AMF → SMF request reuses a target learned in the prior session; these NRF frames are from that history, not new discoveries for this case:' : 'AMF → SMF first request:'} AMF → NRF query frames {routeEvidence.discovery.request_frames.join(', ')}, NRF → AMF response frames {routeEvidence.discovery.response_frames.join(', ')}. {routeEvidence.discovery_scope === 'prior-session' ? 'Business route:' : 'Subsequent business route:'}</p>
          <p className="mt-1"><a className="text-blue-700 underline" href={rawLink(routeEvidence.capture_id, routeEvidence.discovery.request_id)} target="_blank" rel="noreferrer">{routeEvidence.discovery_scope === 'prior-session' ? 'Prior discovery request' : 'Discovery request'}</a><a className="ml-3 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, routeEvidence.discovery.response_id)} target="_blank" rel="noreferrer">{routeEvidence.discovery_scope === 'prior-session' ? 'Prior discovery response' : 'Discovery response'}</a></p>
          {routeEvidence.business.map(leg => <p key={leg.request_id} className="mt-1">
            {leg.source} → {leg.target} request frames {leg.request_frames.join(', ')}; {leg.target} → {leg.source} response frames {leg.response_frames.join(', ')} (HTTP {leg.status}).
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, leg.request_id)} target="_blank" rel="noreferrer">Request payload</a>
            <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, leg.response_id)} target="_blank" rel="noreferrer">Response payload</a>
          </p>)}
          <details className="mt-2"><summary className="cursor-pointer">Startup management route · {routeEvidence.management.length} consumers</summary>
            {routeEvidence.management.map(reg => <p key={reg.nf_type} className="mt-1">{reg.nf_type} registration: {reg.source} → NRF frames {reg.request_frames.join(', ')}, NRF → {reg.source} frames {reg.response_frames.join(', ')}.
              <a className="ml-2 text-blue-700 underline" href={rawLink(routeEvidence.capture_id, reg.request_id)} target="_blank" rel="noreferrer">Source request</a></p>)}
          </details>
          <p className="mt-2">Scope: SCP/SEPP processes remain running; “direct” describes only these consumers' business traffic. {routeEvidence.initial_nf_state === 'prior-session' ? 'All three runs checked prior NAS/N4 establishment and release, deregistration, process continuity, and passive registration readiness. Profile age and async ordering varied; expired profiles are not covered.' : routeEvidence.initial_nf_state === 'prior-registration' ? 'All three runs checked prior registration/deregistration, process continuity, and passive readiness. Profile age and async ordering varied. These captures predate the added UPF-reset contract.' : 'The latter two runs added passive registration readiness checks; startup duration is not treated as a single-variable cause.'} The display control does not reconfigure the network.</p>
        </div>}
        <p className="mt-2 break-all font-mono text-[10px]">Run {variant.run_id} · Capture {variant.capture_id}</p>
          <p className="mt-2">Each run covers the 25 source control-plane steps and 2 user-plane steps, with source operations retained. Parameter and Ericsson product equivalence remain unverified. Other histories and parameter combinations require separate runs.</p>
      </details>}
    </>}
  </div>;
}
