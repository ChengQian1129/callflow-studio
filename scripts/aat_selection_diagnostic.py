"""Join instrumented owner-state decisions to independent same-run packet evidence."""
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from scripts.aat_discovery_comparison import headers
from scripts.aat_loaded_code import verify_unchanged


def events(log, role, pid):
    result = []
    for number, line in enumerate(log.splitlines(), 1):
        if 'AAT_SELECT ' not in line or f'open5gs-{role.lower()}d[{pid}]:' not in line:
            continue
        payload = line.split('AAT_SELECT ', 1)[1].split(' (', 1)[0]
        kind, *values = payload.split()
        result.append({'kind': kind, 'timestamp': datetime.fromisoformat(line.split(' ', 1)[0]).timestamp(),
                       'line_number': number, 'line': line,
                       **dict(part.split('=', 1) for part in values)})
    return result


def verify_decisions(messages, transactions, prior_transactions, log_events, raw_headers, start):
    by_id = {m['id']: m for m in messages}

    def unique(items, description):
        if len(items) != 1:
            raise ValueError('Missing/ambiguous ' + description)
        return items[0]

    def nearest(items, timestamp, description):
        candidates = sorted((abs(e['timestamp']-timestamp), e['line_number'], e) for e in items
                            if abs(e['timestamp']-timestamp)<.05)
        if not candidates or (len(candidates)>1 and candidates[1][0]-candidates[0][0]<=.000001):
            raise ValueError('Missing/ambiguous ' + description)
        return candidates[0][2]

    def response(request):
        m = by_id.get(request['http'].get('response_id'))
        if (not m or m['http'].get('request_id') != request['id']
                or (m['source'],m['target']) != (request['target'],request['source'])
                or not str(m['http'].get('status','')).startswith('2')):
            raise ValueError('Reciprocal successful consumer response is missing')
        return m

    rows = []
    for tx in transactions:
        role, service = tx['requester'], tx['service']
        demand = by_id[tx['consumer_request_id']]
        prior = unique([p for p in prior_transactions
                        if all(p[k] == tx[k] for k in ('requester','target_nf','service'))
                        and urlsplit(by_id[p['consumer_request_id']]['http']['path']).path
                        == urlsplit(demand['http']['path']).path], 'previous same-service demand')
        old_demand = by_id[prior['consumer_request_id']]
        old_response, new_response = response(old_demand), response(demand)
        producer = raw_headers[old_response['id']].get('3gpp-sbi-producer-id')
        h = raw_headers[demand['id']]
        if (not producer or raw_headers[new_response['id']].get('3gpp-sbi-producer-id') != producer
                or h.get('3gpp-sbi-discovery-target-nf-instance-id') or h.get('3gpp-sbi-target-apiroot')):
            raise ValueError('Producer provenance or current unknown-target condition does not match')
        stream = log_events[role]
        slot = nearest([e for e in stream if e['kind']=='slot' and e.get('service')==service
                       and e['timestamp'] >= start], demand['timestamp'],
                      'current service selection (journal association window, not packet chronology)')
        if slot.get('producer') != 'none' or slot.get('hit') != 'no':
            raise ValueError('Current service selection slot is not empty/missing')
        same_xact = lambda e: all(e.get(k)==slot[k] for k in ('object','owner_id','xact','service'))
        global_lookup = unique([e for e in stream if e['kind']=='global' and same_xact(e)
                                and e['line_number']>slot['line_number']], 'same-transaction global result')
        if global_lookup.get('producer') != 'none':
            raise ValueError('Global lookup actually selected a producer')
        rejection = unique([e for e in stream if e['kind']=='reject-service'
                            and slot['line_number'] < e['line_number'] < global_lookup['line_number']
                            and e.get('producer')==producer and e.get('requested')==service
                            and e.get('requester')==role and e.get('target')==tx['target_nf']], 'retained producer rejection')
        if rejection.get('services') != '0':
            raise ValueError('Retained producer has service entries; requires another explanation')
        old_learn = unique([e for e in stream if e['kind']=='learn' and e.get('service')==service
                            and e.get('producer')==producer and e['timestamp']<start
                            and abs(e['timestamp']-old_response['timestamp']) < .05], 'previous Producer-Id learning')
        freed = unique([e for e in stream if e['kind']=='free-slot' and e.get('object')==old_learn['object']
                        and e.get('service')==service and e.get('producer')==producer
                        and old_learn['line_number'] < e['line_number'] < slot['line_number']], 'old owner slot release')
        old_slot = nearest([e for e in stream if e['kind']=='slot' and e.get('service')==service
                           and e.get('object')==old_learn['object']], old_demand['timestamp'], 'old owner identity')
        if old_slot['owner_id']==slot['owner_id'] or old_slot['object']==slot['object']:
            raise ValueError('Diagnostic does not demonstrate distinct owner generations')
        learned = unique([e for e in stream if e['kind']=='learn' and e.get('object')==slot['object']
                          and e.get('service')==service and e.get('producer')==producer
                          and e['line_number']>global_lookup['line_number']
                          and abs(e['timestamp']-new_response['timestamp'])<.05], 'current Producer-Id learning')
        discovery, discovery_response = (by_id[tx[k]] for k in ('discovery_request_id','discovery_response_id'))
        forwarded = by_id[tx['forwarded_request_id']]
        if not (max(demand['frames']) < min(discovery['frames'])
                and max(discovery['frames']) < min(discovery_response['frames'])
                and max(discovery_response['frames']) < min(forwarded['frames'])):
            raise ValueError('Actual demand/discovery/forwarding chronology is wrong')
        rows.append({'requester':role,'target_nf':tx['target_nf'],'service':service,'producer_id':producer,
                     'prior_consumer_request_id':old_demand['id'],'prior_consumer_response_id':old_response['id'],
                     **{k:tx[k] for k in ('consumer_request_id','discovery_request_id','discovery_response_id','forwarded_request_id')},
                     'consumer_response_id':new_response['id'],'demand_frames':demand['frames'],
                     'log_evidence':{'old_slot':old_slot,'old_learn':old_learn,'old_free':freed,
                                     'new_slot':slot,'rejected_stub':rejection,'global_result':global_lookup,'new_learn':learned}})
    return rows


def audit(root, capture_id):
    if not re.fullmatch(r'[A-Za-z0-9_-]+',capture_id):
        raise ValueError('Invalid diagnostic capture identity')
    directory = root/'lab-data/captures'/capture_id
    load = lambda p: json.loads(p.read_text(encoding='utf8'))
    procedure = load(directory/'procedure.json')
    trace_path = root/'lab-data/aat-evidence'/(capture_id+'-e2e-trace.json')
    proof_path = root/'lab-data/aat-evidence'/(capture_id+'-flow-verification.json')
    trace, proof, raw = load(trace_path), load(proof_path), load(directory/'capture.json')
    if (procedure.get('capture_id')!=capture_id or raw.get('id')!=capture_id
            or any(obj.get('capture_id')!=capture_id for obj in (trace,proof))
            or any(procedure.get(k)!=obj.get(k) for obj in (trace,proof)
                   for k in ('source_name','source_object_id'))
            or trace.get('source_member_sha256')!=proof.get('source_member_sha256')
            or not procedure['case_runtime'].get('selection_diagnostic')
            or procedure['restoration']!='proven' or proof['signaling_flow_reproduced'] is not True
            or proof['observed_control_plane_steps']!=25 or proof['observed_user_plane_steps']!=2
            or not all(v is True for v in proof['checks'].values())
            or {procedure['run_id'],trace['run_id'],proof['run_id']} != {procedure['run_id']}):
        raise ValueError('Independent diagnostic run/full source-flow binding is incomplete')
    digest = hashlib.sha256((directory/'signaling.pcap').read_bytes()).hexdigest()
    pcap_path = (directory/'signaling.pcap').relative_to(root).as_posix()
    proof_pcaps = [a for a in proof['artifacts'] if a['path']==pcap_path]
    if (any(x['pcap_sha256']!=digest for x in (trace,raw))
            or len(proof_pcaps)!=1 or proof_pcaps[0]['sha256']!=digest):
        raise ValueError('Diagnostic PCAP hash binding failed')
    for artifact in proof['artifacts']:
        path = (root/artifact['path']).resolve()
        if (not path.is_relative_to(root.resolve()) or not path.is_file()
                or hashlib.sha256(path.read_bytes()).hexdigest()!=artifact['sha256']):
            raise ValueError('Diagnostic proof artifact hash binding failed')
    for key in ('loaded_code_after_history','loaded_code_after_case'):
        verify_unchanged(procedure['loaded_code_before_history'],procedure[key])
    expected = procedure['case_runtime']['diagnostic_build']['libraries']
    for service in procedure['loaded_code_before_history']['services'].values():
        for file in service['files']:
            if Path(file['path']).name.startswith('libogs') and expected.get(file['path'])!=file['sha256']:
                raise ValueError('Diagnostic loaded library/build receipt mismatch')
    nrf = trace['nrf_audit']
    prior = nrf['prior_registration_discovery']['transactions']
    if len(prior)!=16 or len(nrf['transactions'])!=7:
        raise ValueError('Diagnostic differs from predeclared discovery counts; investigate')
    logs, paths = {}, [directory/'procedure.json',directory/'capture.json',trace_path,proof_path]
    for role in ('AUSF','PCF','SMF'):
        path=directory/('open5gs-'+role.lower()+'d.log');paths.append(path)
        pid=procedure['loaded_code_before_history']['services']['open5gs-'+role.lower()+'d']['pid']
        logs[role]=events(path.read_text(encoding='utf8'),role,pid)
    raw_headers={}
    for tx in [*prior,*nrf['transactions']]:
        mid=tx['consumer_request_id']; by_id={m['id']:m for m in raw['messages']}
        for key in (mid,by_id[mid]['http']['response_id']):
            path=directory/'messages'/(key+'.json');paths.append(path);raw_headers[key]=headers(load(path))
    rows=verify_decisions(raw['messages'],nrf['transactions'],prior,logs,raw_headers,procedure['selection_start_time'])
    # The existing exporter supports direct-script imports from its own directory.
    import sys
    script_directory = str(Path(__file__).resolve().parent)
    if script_directory not in sys.path:
        sys.path.insert(0,script_directory)
    from record_aat_sm_ue_release_flow import verify_contract
    selected = [m for m in raw['messages'] if m.get('frames')
                and trace['capture_scope']['start_frame']<=min(m['frames'])
                and max(m['frames'])<=trace['capture_scope']['end_frame']]
    aligned = verify_contract(selected)
    published = {r['original_step']:r['local_messages'] for r in proof['rows'] if r['original_step'] in aligned}
    if published!={step:r['local_messages'] for step,r in aligned.items()}:
        raise ValueError('Diagnostic original-source flow alignment does not replay')
    return {**{k:proof[k] for k in ('source_name','source_object_id','source_member_sha256')},
            'capture_id':capture_id,'run_id':procedure['run_id'],'pcap_sha256':digest,
            'scenario':trace['scenario'],
            'loaded_process_count':len(procedure['loaded_code_before_history']['services']),
            'source_control_plane_steps':len(aligned),'source_user_plane_steps':proof['observed_user_plane_steps'],
            'prior_discoveries':16,'selected_discoveries':7,'rows':rows,
            'scope':'Separate instrumented local runtime; does not retrospectively observe heap/library state in earlier recordings or certify Ericsson implementation behavior.',
            'journal_association_window_seconds':.05,
            'artifacts':[{'path':p.relative_to(root).as_posix(),'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}
                         for p in sorted(set(paths))]}


if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('capture_id');args=parser.parse_args()
    root=Path(__file__).resolve().parents[1]
    report=audit(root,args.capture_id)
    out=root/'outputs'/('selection-diagnostic-'+args.capture_id+'.json')
    out.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
    print(json.dumps({'rows':len(report['rows']),'report':str(out)}))
