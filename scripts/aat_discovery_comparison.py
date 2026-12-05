"""Case-local evidence for repeated discovery versus reuse of an NRF-learned target."""
import hashlib
import json
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def headers(message):
    result = {}
    def walk(nodes):
        for node in nodes:
            label = node.get('label', '')
            if label.startswith('Header: ') and ': ' in label[8:]:
                name, value = label[8:].split(': ', 1)
                if name.lower() in result:
                    raise ValueError('Ambiguous repeated header')
                result[name.lower()] = value
            walk(node.get('children', []))
    walk(message['fields'])
    return result


def verify_reuse(root, baseline_id, consumer_id):
    runs = {}
    for key, cid in [('baseline', baseline_id), ('consumer', consumer_id)]:
        directory = root / 'lab-data/captures' / cid
        trace_path = root / f'lab-data/aat-evidence/{cid}-e2e-trace.json'
        trace = load(trace_path)
        raw = load(directory / 'capture.json')
        digest = hashlib.sha256((directory / 'signaling.pcap').read_bytes()).hexdigest()
        if trace['pcap_sha256'] != digest or raw['pcap_sha256'] != digest:
            raise ValueError('Capture fingerprint mismatch')
        if not trace['nrf_audit']['same_run']:
            raise ValueError('Discovery audit is not same-run')
        runs[key] = {'trace': trace, 'messages': raw['messages'], 'directory': directory,
                     'pcap_sha256': digest}
    d, c = runs['baseline'], runs['consumer']
    if (d['trace']['scenario']['id'] != 'scp-nrf-on-demand'
            or c['trace']['scenario'].get('discovery_owner') != 'consumer'
            or c['trace']['scenario'].get('business_routing') != 'scp'):
        raise ValueError('Comparison conditions mismatch')
    if any(d['trace'][k] != c['trace'][k] for k in ('source_name', 'source_object_id', 'source_member_sha256')):
        raise ValueError('Different original cases')
    counts = lambda run: Counter((t['requester'], t['target_nf'], t['service']) for t in run['trace']['nrf_audit']['transactions'])
    dc, cc = counts(d), counts(c)
    expected_delta = Counter({('UDM', 'UDR', 'nudr-dr'): 1, ('PCF', 'UDR', 'nudr-dr'): 1})
    if dc - cc != expected_delta or cc - dc:
        raise ValueError('Additional discovery differences remain unexplained')
    rows = []
    for requester, later_suffix in [('UDM', '/context-data/smf-registrations/5'), ('PCF', '/sm-data')]:
        row = {'requester': requester, 'service': 'nudr-dr', 'runs': {}}
        for key, run in runs.items():
            tx = [t for t in run['trace']['nrf_audit']['transactions']
                  if (t['requester'], t['target_nf'], t['service']) == (requester, 'UDR', 'nudr-dr')]
            if len(tx) != (2 if key == 'baseline' else 1):
                raise ValueError('Unexpected discovery count for reuse comparison')
            by_id = {m['id']: m for m in run['messages']}
            first = tx[0]
            response = by_id[first['discovery_response_id']]
            endpoint = first['selected_endpoint']
            profile = (response.get('http') or {}).get('body_json') or {}
            if not profile.get('validityPeriod'):
                raise ValueError('Missing NRF result validity')
            candidates = [m for m in run['messages'] if m['source'] == requester and m['target'] == 'SCP'
                          and not (m.get('http') or {}).get('status')
                          and (m.get('http') or {}).get('path', '').split('?')[0].endswith(later_suffix)
                          and min(m['frames']) > max(response['frames'])]
            if not candidates:
                raise ValueError('Missing later business request')
            # Session setup and modification may both update this resource.
            # Compare the first subsequent use; never pick by cross-run message ID.
            later = min(candidates, key=lambda m: min(m['frames']))
            if max(response['frames']) >= min(later['frames']):
                raise ValueError('Later request predates learned target')
            age = later['timestamp'] - response['timestamp']
            if not 0 < age < profile['validityPeriod']:
                raise ValueError('Learned target outside advertised validity')
            detail = load(run['directory'] / 'messages' / (later['id'] + '.json'))
            h = headers(detail)
            target = h.get('3gpp-sbi-target-apiroot')
            if key == 'consumer':
                if urlsplit(target or '').netloc != endpoint:
                    raise ValueError('Later consumer target differs from NRF result')
                forwarded = [m for m in run['messages'] if m['source'] == 'SCP' and m['target'] == 'UDR'
                             and (m.get('http') or {}).get('path') == later['http']['path']
                             and (m.get('http') or {}).get('method') == later['http']['method']
                             and not (m.get('http') or {}).get('status')
                             and (m.get('http') or {}).get('body_json') == later['http'].get('body_json')
                             and min(m['frames']) > max(later['frames'])
                             and min(m['frames']) < min([min(n['frames']) for n in candidates if min(n['frames']) > min(later['frames'])] or [float('inf')])]
                if len(forwarded) != 1 or forwarded[0]['dst_ip'] + ':' + str(forwarded[0]['dst_port']) != endpoint:
                    raise ValueError('Reused target not forwarded to matching producer')
                # Search the entire capture interval, not just retained UI messages.
                from urllib.parse import parse_qs
                queries = [m for m in run['messages'] if '/nnrf-disc/' in (m.get('http') or {}).get('path', '')
                           and not (m.get('http') or {}).get('status')
                           and max(response['frames']) < min(m['frames']) < min(forwarded[0]['frames'])
                           and parse_qs(urlsplit(m['http']['path']).query).get('requester-nf-type') == [requester]
                           and parse_qs(urlsplit(m['http']['path']).query).get('service-names') == ['nudr-dr']]
                if queries:
                    raise ValueError('An intervening query contradicts target reuse')
                followup = forwarded[0]
            else:
                if target or h.get('3gpp-sbi-discovery-target-nf-type') != 'UDR':
                    raise ValueError('Baseline is not delegated rediscovery')
                second = tx[1]
                if second['consumer_request_id'] != later['id'] or second['selected_endpoint'] != endpoint:
                    raise ValueError('Baseline repeated query not linked to later request')
                followup = by_id[second['forwarded_request_id']]
            row['runs'][key] = {'capture_id': run['trace']['capture_id'], 'pcap_sha256': run['pcap_sha256'],
                'first_query_id': first['discovery_request_id'], 'first_query_frames': first['discovery_frames'],
                'first_response_id': response['id'], 'first_response_frames': response['frames'],
                'later_request_id': later['id'], 'later_request_frames': later['frames'],
                'forwarded_id': followup['id'], 'forwarded_frames': followup['frames'],
                'selected_endpoint': endpoint, 'target_apiroot': target,
                'age_seconds': age, 'validity_seconds': profile['validityPeriod'],
                'discovery_transactions': len(tx)}
        rows.append(row)
    return {'artifact_kind': 'aat_discovery_reuse_comparison', 'source_object_id': d['trace']['source_object_id'],
            'source_name': d['trace']['source_name'], 'source_member_sha256': d['trace']['source_member_sha256'],
            'scope': 'Two controlled runs; observed reuse within each fresh-process lifecycle, not a warm-start experiment',
            'rows': rows}


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    result = verify_reuse(root, '20261019-221520-aat-sm-ue-release', '20261019-234001-aat-sm-ue-release')
    path = root / 'lab-data/aat-evidence/sm-ue-release-discovery-comparison.json'
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(path)
