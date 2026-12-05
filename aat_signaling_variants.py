"""Load case-specific, hash-bound recordings without inheriting parent success."""
import hashlib
import json


class VariantEvidenceError(ValueError):
    pass


def bound_json(root, ref, allowed):
    path = (root / ref['path']).resolve()
    if path.parent not in [(root / p).resolve() for p in allowed] or path.suffix != '.json':
        raise VariantEvidenceError('Variant evidence path is outside the allowed directory')
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != ref['sha256']:
        raise VariantEvidenceError('Variant evidence fingerprint mismatch')
    return json.loads(data.decode('utf-8'))


def catalog_for(root, parent):
    path = root / 'lab-data/aat-variants' / (parent['source_object_id'] + '.json')
    if not path.is_file():
        return None
    catalog = json.loads(path.read_text(encoding='utf-8'))
    if any(catalog.get(k) != parent.get(k) for k in ('source_object_id', 'source_name', 'source_member_sha256')):
        raise VariantEvidenceError('Variant catalog original-case identity mismatch')
    ids = [v['id'] for v in catalog['variants']]
    if len(ids) != len(set(ids)) or catalog['baseline_id'] not in ids:
        raise VariantEvidenceError('Invalid variant identities')
    histories = {v['id'] for v in catalog['variants'] if v['conditions'].get('initial_nf_state') == 'prior-registration'}
    if histories != set(catalog.get('knowledge_comparisons', {})):
        raise VariantEvidenceError('History variants require their own causal comparison bindings')
    sessions = {v['id'] for v in catalog['variants'] if v['conditions'].get('initial_nf_state') == 'prior-session'}
    if sessions != set(catalog.get('session_comparisons', {})):
        raise VariantEvidenceError('Prior-session variants require their own matched causal comparison')
    return catalog


def checked_variant(root, parent, catalog, variant_id):
    matches = [v for v in catalog['variants'] if v['id'] == variant_id]
    if len(matches) != 1:
        raise VariantEvidenceError('Unknown case variant')
    variant = matches[0]
    study = bound_json(root, variant['study'], ['lab-data/aat-adapters', 'lab-data/aat-evidence'])
    proof = bound_json(root, variant['proof'], ['lab-data/aat-evidence'])
    manifest = bound_json(root, variant['manifest'], ['lab-data/aat-evidence'])
    for obj in (study, proof, manifest):
        if any(obj.get(k) != parent.get(k) for k in ('source_object_id', 'source_name', 'source_member_sha256')):
            raise VariantEvidenceError('Variant original-case identity mismatch')
        if obj.get('signaling_flow_reproduced') is not True:
            raise VariantEvidenceError('Variant flow is not independently verified')
    local = study['local_trace']
    cid = local['capture_id']
    if not isinstance(cid, str) or not cid or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_' for c in cid):
        raise VariantEvidenceError('Invalid variant capture identity')
    original_steps = lambda obj: [{k: v for k, v in s.items() if k != 'local_alignment'} for s in obj['steps']]
    if original_steps(study) != original_steps(parent):
        raise VariantEvidenceError('Variant rewrites original case steps or operations')
    if cid != variant['capture_id'] or proof.get('capture_id') != cid:
        raise VariantEvidenceError('Variant capture mismatch')
    if proof.get('run_id') != variant['run_id'] or manifest.get('run_id') != variant['run_id']:
        raise VariantEvidenceError('Variant execution mismatch')
    if (manifest.get('flow_verification_ref') != variant['proof']['path']
            or manifest.get('same_run') is not True or manifest.get('cross_run_composition') is not False):
        raise VariantEvidenceError('Variant manifest verification binding mismatch')
    if (proof.get('same_run') is not True or proof.get('cross_run_composition') is not False
            or not proof.get('checks') or not all(v is True for v in proof['checks'].values())
            or proof.get('observed_control_plane_steps') != 25 or proof.get('observed_user_plane_steps') != 2):
        raise VariantEvidenceError('Variant verification incomplete')
    required_artifacts = {f'lab-data/captures/{cid}/signaling.pcap', f'lab-data/captures/{cid}/procedure.json',
                          f'lab-data/captures/{cid}/restoration.json', local['artifact_path']}
    if not required_artifacts.issubset({a['path'] for a in proof['artifacts']}):
        raise VariantEvidenceError('Missing mandatory run evidence')
    for artifact in proof['artifacts']:
        path = (root / artifact['path']).resolve()
        if not path.is_relative_to((root / 'lab-data').resolve()):
            raise VariantEvidenceError('Invalid proof artifact path')
        if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
            raise VariantEvidenceError('Variant run artifact fingerprint mismatch')
        if artifact['path'] == f'lab-data/captures/{cid}/signaling.pcap' and artifact['sha256'] != local['pcap_sha256']:
            raise VariantEvidenceError('Study PCAP binding mismatch')
    procedure = json.loads((root / 'lab-data/captures' / cid / 'procedure.json').read_text(encoding='utf-8'))
    scenario = proof.get('scenario') or {}
    # This immutable baseline predates explicit routing/state fields. Its
    # delegated paths were audited from packets; do not default arbitrary runs.
    historical = cid == '20261019-221520-aat-sm-ue-release' and scenario.get('id') == 'scp-nrf-on-demand'
    effective = dict(scenario)
    if historical:
        effective.update(business_routing='scp', nrf_management_routing='scp', initial_nf_state='fresh-processes')
    expected_owner = 'consumer' if scenario.get('discovery_owner') == 'consumer' else 'scp'
    if (variant['conditions']['discovery_owner'] != expected_owner
            or variant['conditions']['business_routing'] != effective.get('business_routing')
            or variant['conditions']['nrf_management_routing'] != effective.get('nrf_management_routing')
            or variant['conditions']['initial_nf_state'] != effective.get('initial_nf_state')
            or variant['conditions'].get('pfcp_peer_state') != effective.get('pfcp_peer_state')
            or variant['conditions']['discovery_timing'] != scenario.get('discovery_mode')
            or procedure.get('run_id') != variant['run_id']
            or procedure.get('scenario') != scenario):
        raise VariantEvidenceError('Variant conditions do not match executed scenario')
    return variant, study


def checked_knowledge(root, parent, catalog, history_id, *, comparison_key='knowledge_comparisons'):
    data = bound_json(root, catalog[comparison_key][history_id], ['lab-data/aat-evidence'])
    if data.get('history_variant_id') != history_id or any(data.get(k) != parent.get(k)
            for k in ('source_object_id', 'source_name', 'source_member_sha256')):
        raise VariantEvidenceError('History comparison identity mismatch')
    for label in ('cold', 'history'):
        variant, study = checked_variant(root, parent, catalog, data[label + '_variant_id'])
        if (data[label + '_capture_id'] != variant['capture_id'] or data[label + '_run_id'] != variant['run_id']
                or data[label + '_pcap_sha256'] != study['local_trace']['pcap_sha256']):
            raise VariantEvidenceError('History comparison run binding mismatch')
    for artifact in data['artifacts']:
        path = (root / artifact['path']).resolve()
        if not any(path.is_relative_to((root / 'lab-data/captures' / data[label + '_capture_id']).resolve())
                   for label in ('cold', 'history')) or path.suffix not in (('.json', '.log') if comparison_key == 'session_comparisons' else ('.json',)):
            raise VariantEvidenceError('Invalid history comparison artifact path')
        if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
            raise VariantEvidenceError('History comparison input fingerprint mismatch')
    return data


def checked_selection_diagnostic(root, parent, catalog, history_id):
    """Validate a separate implementation experiment without merging its trace."""
    ref = catalog.get('selection_diagnostics',{}).get(history_id)
    if ref is None:
        return None
    data = bound_json(root,ref,['lab-data/aat-evidence'])
    variant = next(v for v in catalog['variants'] if v['id']==history_id)
    if (any(data.get(k)!=parent.get(k) for k in ('source_name','source_object_id','source_member_sha256'))
            or data.get('capture_id')==variant['capture_id'] or data.get('run_id')==variant['run_id']
            or any(data.get('scenario',{}).get(k)!=variant['conditions'].get(k)
                   for k in ('discovery_owner','business_routing','nrf_management_routing','initial_nf_state','pfcp_peer_state'))):
        raise VariantEvidenceError('Independent selection diagnostic identity or condition mismatch')
    from scripts.aat_selection_diagnostic import audit
    if audit(root,data['capture_id'])!=data:
        raise VariantEvidenceError('Independent selection diagnostic does not replay')
    return data


def checked_routing(root, parent, catalog):
    data = bound_json(root, catalog['routing_comparison'], ['lab-data/aat-evidence'])
    if any(data.get(k) != parent.get(k) for k in ('source_object_id', 'source_name', 'source_member_sha256')):
        raise VariantEvidenceError('Routing comparison identity mismatch')
    captures = set()
    for variant_id, run in data['runs'].items():
        variant, study = checked_variant(root, parent, catalog, variant_id)
        if (run['capture_id'] != variant['capture_id'] or run['run_id'] != variant['run_id']
                or run['pcap_sha256'] != study['local_trace']['pcap_sha256']
                or run['initial_nf_state'] != variant['conditions']['initial_nf_state']):
            raise VariantEvidenceError('Routing comparison capture or initial-state mismatch')
        captures.add((root / 'lab-data/captures' / run['capture_id']).resolve())
        if run.get('matched_cold_variant_id'):
            cold, _ = checked_variant(root, parent, catalog, run['matched_cold_variant_id'])
            if (run['initial_nf_state'] != 'prior-session'
                    or cold['conditions']['initial_nf_state'] != 'fresh-processes'
                    or any(cold['conditions'].get(k) != variant['conditions'].get(k)
                           for k in ('business_routing', 'nrf_management_routing', 'discovery_owner', 'pfcp_peer_state'))):
                raise VariantEvidenceError('Routing comparison cold control mismatch')
            captures.add((root / 'lab-data/captures' / cold['capture_id']).resolve())
    if not data.get('artifacts'):
        raise VariantEvidenceError('Routing comparison lacks bound inputs')
    for artifact in data['artifacts']:
        path = (root / artifact['path']).resolve()
        if path.suffix not in ('.json', '.pdml', '.log') or not any(path.is_relative_to(c) for c in captures):
            raise VariantEvidenceError('Invalid routing comparison input path')
        if hashlib.sha256(path.read_bytes()).hexdigest() != artifact['sha256']:
            raise VariantEvidenceError('Routing comparison input fingerprint mismatch')
    return data
