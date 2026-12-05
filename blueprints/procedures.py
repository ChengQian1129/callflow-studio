"""Procedure Explorer API — serves 3GPP procedure definitions, Dallas mappings, and SUT topologies."""
import copy
import hashlib
import json
import os
import sys
from pathlib import Path
from flask import Blueprint, jsonify, request
from aat_signaling_variants import catalog_for, checked_variant, checked_knowledge, checked_routing, checked_selection_diagnostic, bound_json, VariantEvidenceError
_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT / 'specs' / 'truth_pipeline'))
from config_utils import published_truth_jsonl_paths
from public_truth_projection import PublicTruthProjectionError, frozen_public_truth_projection_session, get_public_truth_projection_context, project_public_truth_record_in_session
procedures_bp = Blueprint('procedures', __name__)
_DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'specs', 'procedures')
_procedures = []
_dallas_mapping = {}
_sut_topologies = []
_context_bindings = []
_lt_topologies = []
_variants = []
_sub_procedures = []
_aat_catalog = {}
_aat_dossiers = {}
_aat_dossier_index = {}
_aat_dossiers_extracted = {}
_aat_case_studies = {}
_VARIANT_FLOW_ALIASES = {'registration_5gc': {'registration', 'registration-and-session', 'periodic-registration', 'mobility-registration', 'registration-reject', 'registration-timeout', 'registration-accept-stale'}, 'pdu_session_establishment_5gc': {'pdu-session', 'additional-pdu-session', 'emergency-pdu-session', 'registration-and-session', 'pdu-session-reject-dnn', 'pdu-session-reject-slice', 'pdu-session-reject-resources', 'pdu-session-timeout'}, 'pdu_session_modification_5gc': {'qos-flow-modification', 'qos-flow-create', 'qos-flow-delete', 'ue-context-modification', 'af-sm-policy-update-partial'}, 'pdu_session_release_5gc': {'pdu-release', 'pdu-release-timeout', 'roaming-ue-requested-release'}, 'service_request_5gc': {'service-request', 'network-service-request', 'network-service-request-timeout', 'service-request-reject'}, 'an_release_5gc': {'an-release', 'an-release-repeated'}, 'n2_handover_5gc': {'5gc-n2-handover', '5gc-n2-handover-preparation', '5gc-n2-handover-execution'}, 'xn_handover_5gc': {'5gc-xn-handover'}}

def _lab_flow_evidence():
    """Index retained procedure runs for catalog-to-evidence presentation.

    This intentionally reads only retained ``run.json`` plus the PCAP marker;
    it never infers a variant result from a procedure definition.
    """
    captures = _ROOT / 'lab-data' / 'captures'
    by_procedure = {}
    if not captures.is_dir():
        return by_procedure
    for path in captures.glob('*/run.json'):
        try:
            run = json.loads(path.read_text(encoding='utf-8'))
            procedure_id = str(run.get('procedure_id') or '').strip()
            if not procedure_id or not (path.parent / 'signaling.pcap').is_file():
                continue
            by_procedure.setdefault(procedure_id, []).append(path.parent.name)
        except (OSError, ValueError, TypeError):
            continue
    return by_procedure

def _variant_evidence(procedure_id, evidence_index=None):
    """Return honest procedure-level evidence metadata for one model."""
    evidence_index = _lab_flow_evidence() if evidence_index is None else evidence_index
    flow_ids = set(_VARIANT_FLOW_ALIASES.get(procedure_id, set()))
    canonical = procedure_id.lower().removesuffix('_5gc').removesuffix('_epc').replace('_', '-')
    flow_ids.add(canonical)
    captures = sorted({capture_id for flow_id in flow_ids for capture_id in evidence_index.get(flow_id, [])})
    if captures:
        return {'status': 'procedure_evidence', 'capture_count': len(captures), 'flow_ids': sorted((flow_id for flow_id in flow_ids if flow_id in evidence_index)), 'exact_variant_capture_count': 0, 'note': 'A local PCAP is linked to the parent procedure; this does not prove that the variant ran independently.'}
    return {'status': 'catalog_only', 'capture_count': 0, 'flow_ids': [], 'exact_variant_capture_count': 0, 'note': 'Only the catalog/specification model is available; no local PCAP is linked to the parent procedure.'}

def _with_variant_evidence(proc, evidence_index=None):
    """Copy a variant model and annotate each variant without mutating globals."""
    result = copy.deepcopy(proc)
    evidence = _variant_evidence(result.get('procedure', ''), evidence_index)
    for variant in result.get('variants', []):
        variant['evidence'] = dict(evidence)
    result['evidence_summary'] = {'catalog_variant_count': len(result.get('variants', [])), 'procedure_evidence_variant_count': sum((1 for _ in result.get('variants', []) if evidence['status'] == 'procedure_evidence')), 'direct_variant_evidence_count': 0, 'status': evidence['status'], 'capture_count': evidence['capture_count'], 'flow_ids': evidence['flow_ids'], 'note': evidence['note']}
    return result

def _display_name(item, fallback=''):
    """Return the stable display label used by the procedure API."""
    if not isinstance(item, dict):
        return fallback
    for field in ('name', 'description'):
        value = item.get(field)
        if isinstance(value, str) and value.strip():
            return value.strip()
    identifier = str(item.get('id') or item.get('procedure') or fallback).strip()
    return identifier.replace('_', ' ') if identifier else ''

def _aat_identity_index(rows):
    """Original object identity, never a display-name deduplication key."""
    result = {}
    for row in rows:
        identifier = row.get('source_object_id')
        if not identifier or identifier in result:
            raise ValueError('Missing or duplicate AAT original object identity')
        result[identifier] = row
    return result

def _normalize_variant_model(model):
    """Adapt description-based L1 models to the API's display-name contract."""
    if not isinstance(model, dict):
        return
    model['name'] = _display_name(model, str(model.get('procedure') or ''))
    for variant in model.get('variants', []):
        if isinstance(variant, dict):
            variant['name'] = _display_name(variant, str(variant.get('id') or ''))

def _load_data():
    global _procedures, _dallas_mapping, _sut_topologies, _context_bindings, _lt_topologies, _aat_catalog, _aat_dossiers, _aat_dossier_index, _aat_dossiers_extracted, _aat_case_studies
    path = os.path.join(_DATA_DIR, '5gc_procedures.json')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as f:
            _procedures = json.load(f)
    path = os.path.join(_DATA_DIR, 'dallas_mapping.json')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as f:
            _dallas_mapping = json.load(f)
    path = os.path.join(_DATA_DIR, 'sut_topologies.json')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as f:
            _sut_topologies = json.load(f).get('topologies', [])
    bindings_dir = os.path.join(_DATA_DIR, 'context_bindings')
    if os.path.isdir(bindings_dir):
        for fname in os.listdir(bindings_dir):
            if fname.endswith('.json'):
                with open(os.path.join(bindings_dir, fname), encoding='utf-8') as f:
                    _context_bindings.append(json.load(f))
    lt_topo_path = os.path.join(_DATA_DIR, 'lt_topologies_complete.json')
    if os.path.exists(lt_topo_path):
        with open(lt_topo_path, encoding='utf-8') as f:
            _lt_topologies = json.load(f).get('services', [])
    aat_path = os.path.join(_ROOT, 'lab-data', 'aat-1.29-supported-catalog.json')
    if os.path.exists(aat_path):
        with open(aat_path, encoding='utf-8') as f:
            _aat_catalog = json.load(f)
    dossier_path = os.path.join(_ROOT, 'lab-data', 'aat-1.29-dossiers.json')
    if os.path.exists(dossier_path):
        with open(dossier_path, encoding='utf-8') as f:
            payload = json.load(f)
            _aat_dossiers = _aat_identity_index(payload.get('dossiers', []))
    dossier_index_path = os.path.join(_ROOT, 'lab-data', 'aat-1.29-dossier-index.json')
    if os.path.exists(dossier_index_path):
        with open(dossier_index_path, encoding='utf-8') as f:
            payload = json.load(f)
            _aat_dossier_index = _aat_identity_index(payload.get('records', []))
    extracted_path = os.path.join(_ROOT, 'lab-data', 'aat-1.29-all-dossiers.json')
    if os.path.exists(extracted_path):
        with open(extracted_path, encoding='utf-8') as f:
            payload = json.load(f)
            _aat_dossiers_extracted = _aat_identity_index(payload.get('dossiers', []))
    _aat_case_studies = {}
    review_queue_path = _ROOT / 'lab-data' / 'aat-1.29-review-queue.json'
    adapter_root = (_ROOT / 'lab-data' / 'aat-adapters').resolve()
    if review_queue_path.exists():
        with review_queue_path.open(encoding='utf-8') as f:
            review_queue = json.load(f)
        for row in review_queue.get('cases', []):
            for reference_key in ('supplemental_review_ref', 'supplemental_case_study_ref'):
                relative = row.get(reference_key)
                if not isinstance(relative, str) or not relative.startswith('lab-data/aat-adapters/'):
                    continue
                review_path = (_ROOT / relative).resolve()
                if review_path.parent != adapter_root or not review_path.is_file():
                    continue
                try:
                    with review_path.open(encoding='utf-8') as f:
                        review = json.load(f)
                except (OSError, ValueError):
                    continue
                if review.get('artifact_kind') == 'aat_case_specific_study' and review.get('source_object_id') == row.get('source_object_id') and (review.get('source_name') == row.get('source_name')) and (review.get('archive_path') == row.get('archive_path')) and (review.get('source_member_sha256') == row.get('source_member_sha256')):
                    _aat_case_studies[row['source_object_id']] = review
    global _binding_aliases
    alias_path = os.path.join(_DATA_DIR, 'binding_aliases.json')
    if os.path.exists(alias_path):
        with open(alias_path, encoding='utf-8') as f:
            _binding_aliases = json.load(f)
    else:
        _binding_aliases = {}
    for cb in _context_bindings:
        bindings = cb if isinstance(cb, list) else cb.get('bindings', [])
        extras = []
        for b in bindings:
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie', '')).lower()
                if name in _binding_aliases:
                    alias_target = _binding_aliases[name]
                    extra = dict(b)
                    extra['ie_name'] = alias_target
                    extra['_aliased_from'] = name
                    extras.append(extra)
        if extras:
            if isinstance(cb, list):
                cb.extend(extras)
            else:
                cb.get('bindings', []).extend(extras)
    variants_dir = os.path.join(_DATA_DIR, 'variants')
    if os.path.isdir(variants_dir):
        for fname in sorted(os.listdir(variants_dir)):
            if fname.endswith('.json'):
                with open(os.path.join(variants_dir, fname), encoding='utf-8') as f:
                    model = json.load(f)
                _normalize_variant_model(model)
                _variants.append(model)
    sub_proc_path = os.path.join(_DATA_DIR, 'sub_procedures_library.json')
    if os.path.exists(sub_proc_path):
        with open(sub_proc_path, encoding='utf-8') as f:
            _sub_procedures.extend(json.load(f).get('sub_procedures', []))
    ie_filters_dir = os.path.join(_DATA_DIR, 'overlay', 'dallas', 'ie_filters')
    if os.path.isdir(ie_filters_dir):
        for fname in os.listdir(ie_filters_dir):
            if not fname.endswith('.json'):
                continue
            with open(os.path.join(ie_filters_dir, fname), encoding='utf-8') as f:
                data = json.load(f)
            proc_id = data.get('procedure', '')
            proc = next((p for p in _variants if p.get('procedure') == proc_id), None)
            if not proc:
                continue
            for filt in data.get('filters', []):
                variant = next((v for v in proc['variants'] if v['id'] == filt['variant_id']), None)
                if not variant:
                    continue
                tr = filt.get('truth_ref', '')

                def _inject_filter(steps):
                    for step in steps:
                        if step.get('truth_ref') == tr and step.get('type') == 'message':
                            step['ie_filter'] = {'absent': filt['absent']}
                            return True
                        if step.get('steps') and _inject_filter(step['steps']):
                            return True
                    return False
                _inject_filter(variant.get('steps', []))
    notes_dir = os.path.join(_DATA_DIR, 'overlay', 'dallas', 'variant_notes')
    if os.path.isdir(notes_dir):
        for fname in os.listdir(notes_dir):
            if not fname.endswith('.json'):
                continue
            with open(os.path.join(notes_dir, fname), encoding='utf-8') as f:
                data = json.load(f)
            proc_id = data.get('procedure', '')
            proc = next((p for p in _variants if p.get('procedure') == proc_id), None)
            if not proc:
                continue
            for vn in data.get('variant_notes', []):
                variant = next((v for v in proc['variants'] if v['id'] == vn['variant_id']), None)
                if not variant:
                    continue
                if vn.get('notes'):
                    variant['notes'] = vn['notes']
                if vn.get('triggers'):
                    variant['triggers'] = vn['triggers']
_load_data()

@procedures_bp.route('/api/procedures/aat-catalog', methods=['GET'])
def aat_catalog():
    """Return original AAT cases and explicitly candidate local procedures."""
    if not _aat_catalog:
        return (jsonify({'available': False, 'reason': 'AAT catalog has not been generated'}), 404)
    query = request.args.get('q', '').strip().lower()
    procedures = {p.strip() for p in request.args.get('procedure', '').split(',') if p.strip()}
    function = request.args.get('function', '').strip().lower()
    protocol = request.args.get('protocol', '').strip().lower()
    vendor = request.args.get('vendor', '').strip().lower()
    cases = _aat_catalog.get('test_cases', [])
    dossier_status = {identifier: item.get('status') for identifier, item in _aat_dossiers.items()}
    cases = [dict(case, review_status=dossier_status.get(case.get('source_object_id'), case.get('review_status', 'unassessed'))) for case in cases]
    cases = [dict(case, signaling_flow_reproduced=_aat_case_studies.get(case.get('source_object_id'), {}).get('signaling_flow_reproduced', False)) for case in cases]
    if query:
        cases = [c for c in cases if any((query in str(c.get(key, '')).lower() for key in ('name', 'description', 'source_object_id', 'archive_path')))]
    if procedures:
        cases = [c for c in cases if procedures.intersection(c.get('candidate_procedures', []))]
    if function:
        cases = [c for c in cases if str(c.get('function_hint', '')).lower() == function]
    if protocol:
        cases = [c for c in cases if protocol in {str(item).lower() for item in c.get('protocol_hints', [])}]
    if vendor:
        cases = [c for c in cases if vendor in {str(item).lower() for item in c.get('vendor_dependency_hints', [])}]
    try:
        limit = min(max(int(request.args.get('limit', 100)), 1), 1000)
    except ValueError:
        limit = 100
    return jsonify({'available': True, 'source': _aat_catalog.get('source', {}), 'security': _aat_catalog.get('security', {}), 'counts': _aat_catalog.get('counts', {}), 'candidate_procedure_counts': _aat_catalog.get('candidate_procedure_counts', {}), 'test_cases': cases[:limit], 'customized_procedures': _aat_catalog.get('customized_procedures', []), 'test_collections': _aat_catalog.get('test_collections', [])})

@procedures_bp.route('/api/procedures/aat-dossiers', methods=['GET'])
def aat_dossiers():
    """Return step-level redacted dossiers; never exposes archive resources."""
    if not _aat_dossier_index and (not _aat_dossiers):
        return (jsonify({'available': False, 'reason': 'No dossiers have been generated'}), 404)
    source_name = request.args.get('name', '')
    object_id = request.args.get('object_id', '')
    if source_name or object_id:
        known = {**_aat_dossier_index, **_aat_dossiers_extracted, **_aat_dossiers}
        matches = [row for identifier, row in known.items() if (not object_id or identifier == object_id) and (not source_name or row.get('source_name') == source_name)]
        if len(matches) > 1:
            return (jsonify({'available': False, 'reason': 'Ambiguous original name; select object_id', 'object_ids': sorted((row['source_object_id'] for row in matches))}), 409)
        if not matches:
            return (jsonify({'available': False}), 404)
        object_id = matches[0]['source_object_id']
        dossier = _aat_dossiers.get(object_id)
        if dossier:
            response_dossier = {**dossier}
            if object_id in _aat_case_studies:
                response_dossier['case_study'] = _aat_case_studies[object_id]
            return jsonify({'available': True, 'dossier': response_dossier})
        index_record = _aat_dossiers_extracted.get(object_id) or _aat_dossier_index.get(object_id)
        if index_record:
            if index_record.get('analysis_depth') == 'mechanically_extracted':
                index_record = {**index_record, 'analysis_gaps': ['Machine extraction only; semantic equivalence, preconditions, and customer-environment adaptation are unreviewed.']}
            else:
                index_record = {**index_record, 'analysis_gaps': ['Step-by-step IE/signaling analysis is incomplete.', 'No reviewed adapter is defined.', 'No execution evidence is available.'], 'steps': [], 'signaling_sequence': []}
            if object_id in _aat_case_studies:
                index_record = {**index_record, 'case_study': _aat_case_studies[object_id]}
            return jsonify({'available': True, 'dossier': index_record})
        return (jsonify({'available': False}), 404)
    status = request.args.get('status', '').strip()
    items = list(_aat_dossier_index.values()) if _aat_dossier_index else list(_aat_dossiers.values())
    if status:
        items = [item for item in items if item.get('status') == status]
    return jsonify({'available': True, 'count': len(items), 'dossiers': items})

@procedures_bp.route('/api/procedures/aat-variants/<path:source_object_id>', methods=['GET'])
def aat_case_variants(source_object_id):
    parent = _aat_case_studies.get(source_object_id)
    if not parent:
        return (jsonify({'available': False}), 404)
    try:
        catalog = catalog_for(_ROOT, parent)
        if catalog is None:
            return jsonify({'available': False, 'variants': []})
        for item in catalog['variants']:
            checked_variant(_ROOT, parent, catalog, item['id'])
        comparison = bound_json(_ROOT, catalog['comparison'], ['lab-data/aat-evidence'])
        if any((comparison.get(k) != parent.get(k) for k in ('source_object_id', 'source_name', 'source_member_sha256'))):
            raise VariantEvidenceError('Comparison identity mismatch')
        for row in comparison['rows']:
            for label, variant_id in [('baseline', catalog['baseline_id']), ('consumer', 'consumer-discovery')]:
                variant = next((v for v in catalog['variants'] if v['id'] == variant_id))
                _, study = checked_variant(_ROOT, parent, catalog, variant_id)
                if row['runs'][label]['capture_id'] != variant['capture_id'] or row['runs'][label]['pcap_sha256'] != study['local_trace']['pcap_sha256']:
                    raise VariantEvidenceError('Comparison capture mismatch')
        routing = None
        if catalog.get('routing_comparison'):
            routing = checked_routing(_ROOT, parent, catalog)
        knowledge = {}
        for history_id in catalog.get('knowledge_comparisons', {}):
            knowledge[history_id] = checked_knowledge(_ROOT, parent, catalog, history_id)
        sessions = {}
        for history_id in catalog.get('session_comparisons', {}):
            sessions[history_id] = checked_knowledge(_ROOT, parent, catalog, history_id, comparison_key='session_comparisons')
            diagnostic = checked_selection_diagnostic(_ROOT, parent, catalog, history_id)
            if diagnostic:
                sessions[history_id]['implementation_diagnostic'] = diagnostic
        return jsonify({'available': True, 'catalog': catalog, 'comparison': comparison, 'routing_comparison': routing, 'knowledge_comparisons': knowledge, 'session_comparisons': sessions})
    except (OSError, ValueError, KeyError, TypeError, StopIteration) as error:
        return (jsonify({'available': False, 'reason': str(error)}), 409)

@procedures_bp.route('/api/procedures/aat-traces/<path:source_object_id>', methods=['GET'])
def aat_case_trace(source_object_id):
    """Serve only a trace bound to the selected AAT object and its saved evidence."""
    study = _aat_case_studies.get(source_object_id)
    if not study:
        return (jsonify({'available': False}), 404)
    variant = None
    variant_id = request.args.get('variant')
    if variant_id:
        try:
            catalog = catalog_for(_ROOT, study)
            if catalog is None:
                raise VariantEvidenceError('No verified variant catalog for this case')
            variant, study = checked_variant(_ROOT, study, catalog, variant_id)
            if catalog.get('routing_comparison'):
                checked_routing(_ROOT, study, catalog)
            if variant_id in catalog.get('knowledge_comparisons', {}):
                checked_knowledge(_ROOT, study, catalog, variant_id)
            if variant_id in catalog.get('session_comparisons', {}):
                checked_knowledge(_ROOT, study, catalog, variant_id, comparison_key='session_comparisons')
        except (OSError, ValueError, KeyError, TypeError) as error:
            return (jsonify({'available': False, 'reason': str(error)}), 409)
    local_trace = study.get('local_trace') or {}
    relative = local_trace.get('artifact_path')
    if not isinstance(relative, str):
        return (jsonify({'available': False}), 404)
    evidence_root = (_ROOT / 'lab-data' / 'aat-evidence').resolve()
    trace_path = (_ROOT / relative).resolve()
    if trace_path.parent != evidence_root or trace_path.suffix != '.json' or (not trace_path.is_file()):
        return (jsonify({'available': False}), 404)
    try:
        trace_bytes = trace_path.read_bytes()
        trace = json.loads(trace_bytes.decode('utf-8'))
    except (OSError, ValueError):
        return (jsonify({'available': False}), 404)
    trace_digest = local_trace.get('trace_artifact_sha256')
    if trace_digest and hashlib.sha256(trace_bytes).hexdigest() != trace_digest:
        return (jsonify({'available': False, 'reason': 'Trace artifact fingerprint mismatch'}), 409)
    if trace.get('artifact_kind') != 'aat_case_local_signal_trace' or trace.get('source_object_id') != source_object_id or trace.get('source_name') != study.get('source_name') or (trace.get('source_member_sha256') != study.get('source_member_sha256')) or (trace.get('capture_id') != local_trace.get('capture_id')) or (trace.get('pcap_sha256') != local_trace.get('pcap_sha256')) or (trace.get('procedure_id') != local_trace.get('procedure_id')) or (not isinstance(trace.get('steps'), list)):
        return (jsonify({'available': False, 'reason': 'Trace identity or capture fingerprint mismatch'}), 409)
    capture_id = local_trace.get('capture_id')
    if not isinstance(capture_id, str) or not capture_id or any((char not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_' for char in capture_id)):
        return (jsonify({'available': False, 'reason': 'Invalid capture identity'}), 404)
    captures_root = (_ROOT / 'lab-data' / 'captures').resolve()
    pcap_path = (captures_root / capture_id / 'signaling.pcap').resolve()
    if pcap_path.parent.parent != captures_root or not pcap_path.is_file():
        return (jsonify({'available': False, 'reason': 'Captured PCAP is unavailable'}), 404)
    digest = hashlib.sha256()
    with pcap_path.open('rb') as pcap_file:
        for chunk in iter(lambda: pcap_file.read(1024 * 1024), b''):
            digest.update(chunk)
    if digest.hexdigest() != trace.get('pcap_sha256'):
        return (jsonify({'available': False, 'reason': 'Captured PCAP fingerprint mismatch'}), 409)
    return jsonify({'available': True, 'trace': trace, **({'study': study, 'variant': variant} if variant else {})})

@procedures_bp.route('/api/procedures/registry', methods=['GET'])
def list_procedures():
    """List all procedures with metadata (no full steps)."""
    family = request.args.get('family', '').strip().lower()
    q = request.args.get('q', '').strip().lower()
    results = []
    for proc in _procedures:
        if family and proc.get('family') != family:
            continue
        if q:
            searchable = f"{proc.get('name', '')} {proc.get('dallas_case_id', '')} {proc.get('id', '')}".lower()
            if q not in searchable:
                continue
        results.append({'id': proc['id'], 'name': proc['name'], 'family': proc.get('family'), 'spec_ref': proc.get('spec_ref'), 'dallas_case_id': proc.get('dallas_case_id'), 'message_exchanges': proc.get('message_exchanges', 0), 'total_steps': proc.get('total_steps', 0), 'keywords': ' '.join(set([s.get('protocol', '') for s in proc.get('steps', []) if s.get('protocol')] + [s.get('from', '') for s in proc.get('steps', []) if s.get('from')] + [s.get('to', '') for s in proc.get('steps', []) if s.get('to')]))})
    return jsonify(results)

@procedures_bp.route('/api/procedures/<path:proc_id>', methods=['GET'])
def get_procedure(proc_id):
    """Get full procedure detail including message flow steps."""
    for proc in _procedures:
        if proc['id'] == proc_id:
            return jsonify(proc)
    return (jsonify({'message': 'Procedure not found'}), 404)

@procedures_bp.route('/api/procedures/dallas-mapping', methods=['GET'])
def get_dallas_mapping():
    """Get Dallas case_type_dict mapping."""
    family = request.args.get('family', '').strip().lower()
    q = request.args.get('q', '').strip().lower()
    procs = _dallas_mapping.get('procedures', [])
    if family:
        procs = [p for p in procs if p.get('family') == family]
    if q:
        procs = [p for p in procs if q in f"{p.get('step_name', '')} {p.get('case_id', '')}".lower()]
    return jsonify({'procedures': procs, 'version': _dallas_mapping.get('version')})

@procedures_bp.route('/api/procedures/topologies', methods=['GET'])
def get_topologies():
    """Get SUT topology perspectives."""
    family = request.args.get('family', '').strip().lower()
    topos = _sut_topologies
    if family:
        topos = [t for t in topos if t.get('family') == family]
    return jsonify(topos)
_truth_index: dict = {}
_truth_source_paths: dict = {}
_truth_loaded = False
_dallas_overlay: dict = {}

def _get_param_origin(truth_ref, ie_name, truth_param_origin=''):
    """Get param_origin: Dallas overlay takes priority over truth (spec-level)."""
    overlay = _dallas_overlay.get((truth_ref, ie_name))
    if overlay:
        return overlay['dallas_origin']
    return truth_param_origin or ''

def _ensure_truth_index():
    global _truth_index, _truth_source_paths, _truth_loaded, _dallas_overlay
    if _truth_loaded:
        return
    for jsonl_path in published_truth_jsonl_paths():
        with open(jsonl_path, encoding='utf-8') as f:
            for line in f:
                if not line.strip():
                    continue
                entry = json.loads(line)
                entry_id = entry.get('id', '')
                if entry_id:
                    _truth_index[entry_id] = entry
                    _truth_source_paths[entry_id] = Path(jsonl_path)
    overlay_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'specs', 'procedures', 'overlay', 'dallas', 'ie_origins')
    if os.path.isdir(overlay_dir):
        for fname in os.listdir(overlay_dir):
            if not fname.endswith('.json'):
                continue
            with open(os.path.join(overlay_dir, fname), encoding='utf-8') as f:
                data = json.load(f)
            for entry in data.get('entries', []):
                key = (entry['truth_ref'], entry['ie_name'])
                _dallas_overlay[key] = entry
    _truth_loaded = True

def _public_truth_projection_unavailable_response():
    """Fail closed when source-bound public projection cannot be established."""
    response = jsonify({'error': 'public_truth_projection_unavailable'})
    response.status_code = 503
    response.headers['Cache-Control'] = 'no-store'
    return response

def _public_truth_response(payload):
    """Prevent projected truth payloads from extending a prior raw cache entry."""
    response = jsonify(payload)
    response.headers['Cache-Control'] = 'no-store'
    return response

def _project_http_truth_entries(entries):
    """Project HTTP/SBI records in source-bound batches keyed by truth JSONL."""
    grouped = {}
    for truth_ref, entry in entries:
        if not isinstance(entry, dict) or entry.get('protocol') != 'HTTP/SBI':
            continue
        source_path = _truth_source_paths.get(truth_ref)
        if source_path is None:
            raise PublicTruthProjectionError('public_truth_projection_truth_source_missing')
        grouped.setdefault(Path(source_path), []).append((truth_ref, entry))
    projected = {}
    for source_path, records in grouped.items():
        context = get_public_truth_projection_context(truth_path=source_path)
        with frozen_public_truth_projection_session(context) as session:
            for truth_ref, entry in records:
                projected[truth_ref] = project_public_truth_record_in_session(entry, session)
    return projected

def _project_truth_entries(entries):
    """Copy public records and redact only the quarantined HTTP/SBI origins."""
    projected = {}
    http_entries = []
    for truth_ref, entry in entries:
        if isinstance(entry, dict) and entry.get('protocol') == 'HTTP/SBI':
            http_entries.append((truth_ref, entry))
        else:
            projected[truth_ref] = copy.deepcopy(entry)
    projected.update(_project_http_truth_entries(http_entries))
    return projected

@procedures_bp.route('/api/procedures/truth/<path:truth_ref>', methods=['GET'])
def get_truth_detail(truth_ref):
    """Get truth library detail for a message by its truth_ref id."""
    _ensure_truth_index()
    entry = _truth_index.get(truth_ref)
    if not entry:
        return (jsonify({'error': 'not found'}), 404)
    try:
        projected_entry = _project_truth_entries([(truth_ref, entry)])[truth_ref]
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    return _public_truth_response({'id': projected_entry.get('id'), 'message': projected_entry.get('message'), 'protocol': projected_entry.get('protocol'), 'from': projected_entry.get('from'), 'to': projected_entry.get('to'), 'ie_tree': projected_entry.get('ie_tree', [])})

@procedures_bp.route('/api/procedures/<proc_id>/ies', methods=['GET'])
def get_procedure_ies(proc_id):
    """Batch-fetch IE trees for all message steps in a procedure that have truth_ref."""
    _ensure_truth_index()
    proc = next((p for p in _procedures if p.get('id') == proc_id), None)
    if not proc:
        return (jsonify({'error': 'not found'}), 404)
    entries = []
    seen_refs = set()
    for step in proc.get('steps', []):
        ref = step.get('truth_ref')
        if ref and ref in _truth_index and (ref not in seen_refs):
            seen_refs.add(ref)
            entries.append((ref, _truth_index[ref]))
    try:
        projected_entries = _project_truth_entries(entries)
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    result = {}
    for ref, entry in entries:
        result[ref] = projected_entries[ref].get('ie_tree', [])
    return _public_truth_response(result)

@procedures_bp.route('/api/procedures/by-truth/<path:truth_ref>', methods=['GET'])
def get_procedures_by_truth(truth_ref):
    """Find which procedures contain a message with the given truth_ref."""
    results = []
    for proc in _procedures:
        for step in proc.get('steps', []):
            if step.get('truth_ref') == truth_ref:
                results.append({'procedure_id': proc.get('id'), 'procedure_name': proc.get('name'), 'step': step.get('step'), 'from': step.get('from'), 'to': step.get('to')})
                break
    return jsonify(results)

@procedures_bp.route('/api/procedures/<proc_id>/validate', methods=['POST'])
def validate_against_procedure(proc_id):
    """Compare user's steps against spec procedure. Returns coverage report."""
    proc = next((p for p in _procedures if p.get('id') == proc_id), None)
    if not proc:
        return (jsonify({'error': 'not found'}), 404)
    user_steps = request.json or []
    spec_msgs = [s for s in proc.get('steps', []) if s.get('type') == 'message' and s.get('from')]
    matched = []
    missing = []
    for spec_step in spec_msgs:
        key = (spec_step.get('protocol', '').lower(), spec_step.get('from', '').lower(), spec_step.get('to', '').lower())
        found = any(((u.get('protocol', '').lower(), u.get('source', '').lower(), u.get('target', '').lower()) == key for u in user_steps))
        entry = {'step': spec_step.get('step'), 'from': spec_step.get('from'), 'to': spec_step.get('to'), 'protocol': spec_step.get('protocol'), 'description': (spec_step.get('description') or '')[:80]}
        if found:
            matched.append(entry)
        else:
            missing.append(entry)
    return jsonify({'procedure': proc.get('name'), 'spec_steps': len(spec_msgs), 'matched': len(matched), 'missing': missing, 'coverage': round(len(matched) / len(spec_msgs) * 100) if spec_msgs else 0})

@procedures_bp.route('/api/procedures/context-bindings', methods=['GET'])
def get_context_bindings():
    """Get Layer 2 context bindings — maps IE anchors to LT/Dallas config paths."""
    ie = request.args.get('ie', '').strip().lower()
    results = []
    for cb in _context_bindings:
        for b in cb.get('bindings', []):
            if not ie or ie in b.get('ie_anchor', '').lower() or ie in b.get('ie_name', '').lower():
                results.append({**b, 'scenario_family': cb.get('scenario_family')})
    return jsonify({'bindings': results})

@procedures_bp.route('/api/procedures/lt-topologies', methods=['GET'])
def get_lt_topologies():
    """Get LT test service topologies for visualization."""
    return jsonify({'services': _lt_topologies})

@procedures_bp.route('/api/procedures/dallas-baseline', methods=['GET'])
def get_dallas_baseline():
    """Expose the bounded Dallas operational scope without changing L0 truth."""
    scope_path = os.path.join(_DATA_DIR, 'scopes', 'dallas_baseline_v1.json')
    if not os.path.exists(scope_path):
        return (jsonify({'error': 'Dallas baseline scope not found'}), 404)
    with open(scope_path, encoding='utf-8') as f:
        return jsonify(json.load(f))

@procedures_bp.route('/api/procedures/variants', methods=['GET'])
def list_variants():
    """List all procedure variant models with summary info and binding coverage."""
    _ensure_truth_index()
    evidence_index = _lab_flow_evidence()
    binding_names = set()
    not_impl_names = set()
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie') or '').lower()
                if name:
                    if b.get('source_type') == 'not_implemented':
                        not_impl_names.add(name)
                    else:
                        binding_names.add(name)
    results = []
    for proc in _variants:
        variants_info = []
        for v in proc.get('variants', []):
            total_ies = 0
            bound_ies = 0
            not_impl_ies = 0

            def _count_variant_ies(steps):
                nonlocal total_ies, bound_ies, not_impl_ies
                for step in steps:
                    ref = step.get('truth_ref')
                    if ref and ref in _truth_index:

                        def _tally(ies):
                            nonlocal total_ies, bound_ies, not_impl_ies
                            for ie in ies:
                                total_ies += 1
                                name = ie.get('name', '').lower()
                                if name in binding_names:
                                    bound_ies += 1
                                elif name in not_impl_names:
                                    not_impl_ies += 1
                                if ie.get('children'):
                                    _tally(ie['children'])
                        _tally(_truth_index[ref].get('ie_tree', []))
                    if step.get('steps'):
                        _count_variant_ies(step['steps'])
            _count_variant_ies(v.get('steps', []))
            eff_total = max(total_ies - not_impl_ies, 1)
            variants_info.append({'id': v['id'], 'name': v['name'], 'dallas_tc': v.get('dallas_tc', ''), 'step_count': len(v.get('steps', [])), 'ie_total': total_ies, 'ie_bound': bound_ies, 'ie_not_impl': not_impl_ies, 'effective_coverage_pct': round(100 * bound_ies / eff_total), 'evidence': _variant_evidence(proc.get('procedure', ''), evidence_index)})
        evidence = _variant_evidence(proc.get('procedure', ''), evidence_index)
        results.append({'procedure': proc['procedure'], 'name': proc.get('name', ''), 'spec_ref': proc.get('spec_ref', ''), 'nodes_involved': proc.get('nodes_involved', []), 'variant_count': len(proc.get('variants', [])), 'variants': variants_info, 'evidence_summary': {'catalog_variant_count': len(variants_info), 'procedure_evidence_variant_count': len(variants_info) if evidence['status'] == 'procedure_evidence' else 0, 'direct_variant_evidence_count': 0, 'status': evidence['status'], 'capture_count': evidence['capture_count'], 'flow_ids': evidence['flow_ids'], 'note': evidence['note']}})
    return jsonify(results)

@procedures_bp.route('/api/procedures/variants/<procedure_id>', methods=['GET'])
def get_variant_procedure(procedure_id):
    """Get full variant model for a procedure (all variants with steps)."""
    for proc in _variants:
        if proc['procedure'] == procedure_id:
            return jsonify(_with_variant_evidence(proc))
    return (jsonify({'error': 'not found'}), 404)

@procedures_bp.route('/api/procedures/variants/<procedure_id>/<variant_id>', methods=['GET'])
def get_single_variant(procedure_id, variant_id):
    """Get a single variant with expanded sub-procedures and truth IE data."""
    _ensure_truth_index()
    proc = next((p for p in _variants if p['procedure'] == procedure_id), None)
    if not proc:
        return (jsonify({'error': 'procedure not found'}), 404)
    variant = next((v for v in proc.get('variants', []) if v['id'] == variant_id), None)
    if not variant:
        return (jsonify({'error': 'variant not found'}), 404)
    ie_data = {}

    def _flatten_ie_tree(ies, depth=0):
        """Recursively flatten ie_tree: children promoted to top-level with depth marker."""
        result = []
        for ie in ies:
            entry = {k: v for k, v in ie.items() if k != 'children'}
            entry['depth'] = depth
            result.append(entry)
            if ie.get('children'):
                result.extend(_flatten_ie_tree(ie['children'], depth + 1))
        return result

    def _collect_ie_entries(steps, collected):
        for step in steps:
            ref = step.get('truth_ref')
            if step.get('type') == 'message' and ref and (ref in _truth_index):
                collected.setdefault(ref, _truth_index[ref])
            if step.get('steps'):
                _collect_ie_entries(step['steps'], collected)

    def _resolve_ies(steps, projected_entries):
        for step in steps:
            ref = step.get('truth_ref')
            if step.get('type') == 'message' and ref and (ref not in ie_data) and (ref in projected_entries):
                flat = _flatten_ie_tree(projected_entries[ref].get('ie_tree', []))
                for ie in flat:
                    overlay = _dallas_overlay.get((ref, ie.get('name', '')))
                    if overlay:
                        ie['param_origin'] = overlay['dallas_origin']
                ie_data[ref] = flat
            if step.get('steps'):
                _resolve_ies(step['steps'], projected_entries)

    def _resolve_sub(ref_str):
        """Resolve 'procedure/variant_id' from _variants or fall back to _sub_procedures."""
        parts = ref_str.split('/', 1) if '/' in ref_str else (ref_str, None)
        proc_id, var_id = (parts[0], parts[1]) if len(parts) == 2 else (parts[0], None)
        proc = next((p for p in _variants if p['procedure'] == proc_id), None)
        if proc and var_id:
            v = next((v for v in proc.get('variants', []) if v['id'] == var_id), None)
            if v:
                return {'name': v.get('name', ref_str), 'spec_ref': v.get('spec_ref', ''), 'steps': v.get('steps', [])}
        sub = next((s for s in _sub_procedures if s['id'] == ref_str), None)
        if sub:
            return {'name': sub['name'], 'spec_ref': sub.get('spec_ref', ''), 'steps': sub['steps']}
        return None

    def _expand_step(step):
        if step.get('type') == 'sub_procedure':
            resolved = _resolve_sub(step['ref'])
            if resolved:
                return {'type': 'sub_procedure_expanded', 'ref': step['ref'], 'name': resolved['name'], 'spec_ref': resolved.get('spec_ref', ''), 'condition': step.get('condition'), 'note': step.get('note'), 'steps': resolved['steps']}
            return step
        elif step.get('type') == 'group':
            return {**step, 'steps': [_expand_step(gs) for gs in step.get('steps', [])]}
        return step
    expanded_steps = [_expand_step(s) for s in variant.get('steps', [])]
    ie_entries = {}
    _collect_ie_entries(expanded_steps, ie_entries)
    try:
        projected_entries = _project_truth_entries(list(ie_entries.items()))
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    _resolve_ies(expanded_steps, projected_entries)
    annotated_variant = copy.deepcopy(variant)
    annotated_variant['evidence'] = _variant_evidence(procedure_id)
    return _public_truth_response({'procedure': procedure_id, 'procedure_name': proc.get('name', ''), 'variant': {**annotated_variant, 'steps': expanded_steps}, 'nodes_involved': proc.get('nodes_involved', []), 'ie_data': ie_data})

@procedures_bp.route('/api/procedures/sub-procedures', methods=['GET'])
def list_sub_procedures():
    """List all shared sub-procedure components."""
    return jsonify(_sub_procedures)

@procedures_bp.route('/api/procedures/ie-search', methods=['GET'])
def ie_search():
    """Search for an IE across all procedures — shows where it appears and its config chain.
    
    Query params:
      q: IE name search (fuzzy substring match)
    
    Returns: list of {ie_name, message, protocol, direction, procedure, variants[], source_type, chain}
    """
    _ensure_truth_index()
    q = request.args.get('q', '').strip().lower()
    if not q or len(q) < 2:
        return (jsonify({'error': 'query too short (min 2 chars)'}), 400)
    binding_map = {}
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie') or '').lower()
                if name:
                    binding_map[name] = b

    def _contains_matching_ie(ies):
        for ie in ies:
            if q in ie.get('name', '').lower():
                return True
            if ie.get('children') and _contains_matching_ie(ie['children']):
                return True
        return False
    matching_entries = [(msg_id, entry) for msg_id, entry in _truth_index.items() if _contains_matching_ie(entry.get('ie_tree', []))]
    try:
        projected_http_entries = _project_http_truth_entries(matching_entries)
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    ie_hits = {}
    for msg_id, raw_entry in matching_entries:
        entry = projected_http_entries.get(msg_id, raw_entry)

        def _search_ies(ies):
            for ie in ies:
                ie_name = ie.get('name', '')
                if q in ie_name.lower():
                    key = ie_name.lower()
                    if key not in ie_hits:
                        ie_hits[key] = {'ie_name': ie_name, 'messages': [], 'binding': None}
                    ie_hits[key]['messages'].append({'truth_ref': msg_id, 'protocol': entry.get('protocol', ''), 'message': entry.get('message', ''), 'direction': f"{entry.get('from', '')}→{entry.get('to', '')}", 'presence': ie.get('presence', ''), 'param_origin': _get_param_origin(msg_id, ie_name, ie.get('param_origin', ''))})
                if ie.get('children'):
                    _search_ies(ie['children'])
        _search_ies(entry.get('ie_tree', []))
    for key, hit in ie_hits.items():
        b = binding_map.get(key)
        if b:
            hit['binding'] = {'source_type': b.get('source_type', ''), 'origin': b.get('origin', ''), 'chain': b.get('chain')}
    variant_refs = {}
    for proc in _variants:
        for v in proc.get('variants', []):
            for step in v.get('steps', []):
                ref = step.get('truth_ref')
                if ref:
                    variant_refs.setdefault(ref, []).append({'procedure': proc['procedure'], 'variant': v['id']})
                for sub_step in step.get('steps') or []:
                    ref2 = sub_step.get('truth_ref')
                    if ref2:
                        variant_refs.setdefault(ref2, []).append({'procedure': proc['procedure'], 'variant': v['id']})
    results = []
    for key, hit in sorted(ie_hits.items()):
        msgs = hit['messages'][:20]
        for msg in msgs:
            msg['variants'] = variant_refs.get(msg['truth_ref'], [])[:5]
        results.append({'ie_name': hit['ie_name'], 'message_count': len(hit['messages']), 'messages': msgs, 'binding': hit['binding']})
    return _public_truth_response({'query': q, 'results': results[:50]})

@procedures_bp.route('/api/procedures/variants/<procedure_id>/overview', methods=['GET'])
def get_variant_overview(procedure_id):
    """Get compact overview of all variants in a procedure with step summaries and coverage."""
    _ensure_truth_index()
    proc = next((p for p in _variants if p['procedure'] == procedure_id), None)
    if not proc:
        return (jsonify({'error': 'not found'}), 404)
    binding_names = set()
    not_impl_names = set()
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie') or '').lower()
                if name:
                    if b.get('source_type') == 'not_implemented':
                        not_impl_names.add(name)
                    else:
                        binding_names.add(name)

    def _count_ies_flat(ie_tree):
        """Count IEs recursively including children."""
        count = 0
        bound = 0
        not_impl = 0
        for ie in ie_tree:
            name = ie.get('name', '').lower()
            count += 1
            if name in binding_names:
                bound += 1
            elif name in not_impl_names:
                not_impl += 1
            if ie.get('children'):
                c, b, n = _count_ies_flat(ie['children'])
                count += c
                bound += b
                not_impl += n
        return (count, bound, not_impl)
    overview = {'procedure': proc['procedure'], 'name': proc.get('name', ''), 'spec_ref': proc.get('spec_ref', ''), 'nodes_involved': proc.get('nodes_involved', []), 'variants': []}
    for v in proc.get('variants', []):
        steps_summary = []
        total_ies = 0
        bound_ies = 0
        not_impl_ies = 0
        for step in v.get('steps', []):
            if step.get('type') == 'message':
                ref = step.get('truth_ref', '')
                ie_count = 0
                if ref in _truth_index:
                    ies = _truth_index[ref].get('ie_tree', [])
                    c, b, n = _count_ies_flat(ies)
                    ie_count = c
                    total_ies += c
                    bound_ies += b
                    not_impl_ies += n
                steps_summary.append({'protocol': step.get('protocol', ''), 'message': step.get('message', ''), 'from': step.get('from', ''), 'to': step.get('to', ''), 'condition': step.get('condition'), 'ie_count': ie_count})
            elif step.get('type') == 'sub_procedure':
                steps_summary.append({'protocol': '⟿', 'message': step.get('ref', ''), 'condition': step.get('condition')})
            elif step.get('type') == 'group':
                steps_summary.append({'protocol': '◈', 'message': step.get('label', ''), 'condition': step.get('condition')})
        overview['variants'].append({'id': v['id'], 'name': v['name'], 'spec_ref': v.get('spec_ref', ''), 'condition': v.get('condition', ''), 'triggers': v.get('triggers'), 'steps': steps_summary, 'ie_total': total_ies, 'ie_bound': bound_ies, 'ie_not_impl': not_impl_ies, 'effective_coverage_pct': round(100 * bound_ies / max(total_ies - not_impl_ies, 1))})
    return jsonify(overview)

@procedures_bp.route('/api/procedures/config-impact', methods=['GET'])
def config_impact():
    """Reverse lookup: given a config keyword, find all IEs it affects.
    
    Query params:
      q: config key search (matches against lt_gui, dallas_config, runtime_field)
    
    Returns: list of affected IEs with their message context and chain.
    Use case: "I'm changing ms_group_gtp.nssai — what IEs will be affected?"
    """
    q = request.args.get('q', '').strip().lower()
    if not q or len(q) < 3:
        return (jsonify({'error': 'query too short (min 3 chars)'}), 400)
    results = []
    for cb in _context_bindings:
        bindings = cb if isinstance(cb, list) else cb.get('bindings', [])
        scenario = cb.get('scenario_family', '') if isinstance(cb, dict) else ''
        msg_name = cb.get('message', '') if isinstance(cb, dict) else ''
        for b in bindings:
            if not isinstance(b, dict) or not b.get('chain'):
                continue
            chain = b['chain']
            searchable = f"{chain.get('lt_gui', '')} {chain.get('dallas_config', '')} {chain.get('runtime_field', '')}".lower()
            if q in searchable:
                results.append({'ie_name': b.get('ie_name') or b.get('ie', ''), 'message': msg_name, 'scenario': scenario, 'source_type': b.get('source_type', ''), 'chain': chain, 'origin': b.get('origin', '')})
    return jsonify({'query': q, 'count': len(results), 'results': results[:100]})

@procedures_bp.route('/api/procedures/trace', methods=['GET'])
def trace_ie():
    """Trace an IE back to its config source — the core 'reverse trace' use case.
    
    Query params:
      ie: IE name (required)
      message: message name filter (optional, narrows results)
      tool: overlay tool name (default: 'dallas', future: 'ft_tool_x')
    
    Returns: full trace chain including config, origin, and variant presence.
    """
    _ensure_truth_index()
    ie_name = request.args.get('ie', '').strip()
    msg_filter = request.args.get('message', '').strip().lower()
    if not ie_name or len(ie_name) < 2:
        return (jsonify({'error': 'ie parameter required (min 2 chars)'}), 400)
    ie_lower = ie_name.lower()
    binding = None
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie', '')).lower()
                if name == ie_lower:
                    binding = b
                    break
        if binding:
            break
    messages = []
    param_origin = None

    def _contains_target_ie(ies):
        for ie in ies:
            if ie.get('name', '').lower() == ie_lower:
                return True
            if ie.get('children') and _contains_target_ie(ie['children']):
                return True
        return False

    def _search_truth(ies, msg_id, entry):
        nonlocal param_origin
        for ie in ies:
            if ie.get('name', '').lower() == ie_lower:
                messages.append({'truth_ref': msg_id, 'message': entry.get('message', ''), 'protocol': entry.get('protocol', ''), 'direction': f"{entry.get('from', '')}→{entry.get('to', '')}", 'presence': ie.get('presence', '')})
                if ie.get('param_origin') and (not param_origin):
                    param_origin = ie['param_origin']
            if ie.get('children'):
                _search_truth(ie['children'], msg_id, entry)
    matching_entries = []
    for msg_id, entry in _truth_index.items():
        if msg_filter and msg_filter not in entry.get('message', '').lower():
            continue
        if _contains_target_ie(entry.get('ie_tree', [])):
            matching_entries.append((msg_id, entry))
    try:
        projected_http_entries = _project_http_truth_entries(matching_entries)
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    for msg_id, raw_entry in matching_entries:
        entry = projected_http_entries.get(msg_id, raw_entry)
        _search_truth(entry.get('ie_tree', []), msg_id, entry)
    variants_present = []
    variants_absent = []
    for proc in _variants:
        for v in proc.get('variants', []):
            for step in v.get('steps', []):
                if step.get('type') != 'message':
                    continue
                filt = step.get('ie_filter', {})
                absent = filt.get('absent', [])
                if ie_name in absent:
                    variants_absent.append({'procedure': proc['procedure'], 'variant': v['id'], 'variant_name': v['name'], 'dallas_tc': v.get('dallas_tc', '')})
                elif step.get('truth_ref') in [m['truth_ref'] for m in messages]:
                    variants_present.append({'procedure': proc['procedure'], 'variant': v['id'], 'variant_name': v['name'], 'dallas_tc': v.get('dallas_tc', '')})
    l2_origins = []
    for msg in messages:
        overlay = _dallas_overlay.get((msg['truth_ref'], ie_name))
        if overlay:
            l2_origins.append({'truth_ref': msg['truth_ref'], 'dallas_origin': overlay.get('dallas_origin', ''), 'source': overlay.get('source', ''), 'dallas_absent': overlay.get('dallas_absent', False)})
    result = {'ie_name': ie_name, 'source_type': binding.get('source_type') if binding else None, 'chain': binding.get('chain') if binding else None, 'origin': binding.get('origin', '') if binding else '', 'param_origin': param_origin, 'l2_dallas_origins': l2_origins, 'messages': messages[:20], 'variants_present': variants_present, 'variants_absent': variants_absent}
    return _public_truth_response(result)

@procedures_bp.route('/api/procedures/variants/<procedure_id>/<variant_id>/export', methods=['GET'])
def export_variant_markdown(procedure_id, variant_id):
    """Export a variant as formatted markdown text with all config chains.
    
    Use case: paste into test documentation, case design notes, or troubleshooting log.
    """
    _ensure_truth_index()
    proc = next((p for p in _variants if p['procedure'] == procedure_id), None)
    if not proc:
        return (jsonify({'error': 'not found'}), 404)
    variant = next((v for v in proc.get('variants', []) if v['id'] == variant_id), None)
    if not variant:
        return (jsonify({'error': 'variant not found'}), 404)
    binding_map = {}
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                name = (b.get('ie_name') or b.get('ie') or '').lower()
                if name and b.get('chain'):
                    binding_map[name] = b
    lines = []
    lines.append(f"# {proc.get('name', '')} — {variant['name']}")
    lines.append(f'')
    lines.append(f"**Spec:** {variant.get('spec_ref', '')}")
    lines.append(f"**Condition:** {variant.get('condition', '')}")
    triggers = variant.get('triggers', {})
    if triggers:
        lines.append(f'')
        lines.append(f'## Dallas Triggers')
        if triggers.get('dallas_tm_profile'):
            lines.append(f"- **TM Profile:** `{triggers['dallas_tm_profile']}`")
        if triggers.get('dallas_config'):
            lines.append(f"- **Config:** {triggers['dallas_config']}")
        if triggers.get('sut_config'):
            lines.append(f"- **SUT:** {triggers['sut_config']}")
    lines.append(f'')
    lines.append(f'## Message Flow')
    lines.append(f'')
    step_num = 0

    def render_steps(steps, indent=0):
        nonlocal step_num
        prefix = '  ' * indent
        for step in steps:
            if step.get('type') == 'message':
                step_num += 1
                ref = step.get('truth_ref', '')
                cond = f" *({step['condition']})*" if step.get('condition') else ''
                lines.append(f"{prefix}{step_num}. **[{step.get('protocol', '')}]** {step.get('from', '')} → {step.get('to', '')}: {step.get('message', '')}{cond}")
                if ref and ref in _truth_index:
                    config_ies = []
                    absent_set_exp = set(step.get('ie_filter', {}).get('absent', []))

                    def _find_config_ies(ies):
                        for ie in ies:
                            if ie.get('name', '') in absent_set_exp:
                                continue
                            b = binding_map.get(ie.get('name', '').lower())
                            if b and b.get('chain'):
                                config_ies.append(f"  - ⇐ {ie['name']}: `{b['chain'].get('lt_gui', '')}`")
                            if ie.get('children'):
                                _find_config_ies(ie['children'])
                    _find_config_ies(_truth_index[ref].get('ie_tree', []))
                    if config_ies:
                        for cie in config_ies[:8]:
                            lines.append(f'{prefix}   {cie}')
            elif step.get('type') == 'sub_procedure':
                sub = next((s for s in _sub_procedures if s['id'] == step.get('ref', '')), None)
                cond = f" *({step['condition']})*" if step.get('condition') else ''
                lines.append(f"{prefix}⟿ **{(sub['name'] if sub else step.get('ref', ''))}**{cond}")
                if sub:
                    render_steps(sub['steps'], indent + 1)
            elif step.get('type') == 'group':
                cond = f" *({step['condition']})*" if step.get('condition') else ''
                lines.append(f"{prefix}◈ **{step.get('label', '')}**{cond}")
                if step.get('steps'):
                    render_steps(step['steps'], indent + 1)
    render_steps(variant.get('steps', []))
    from flask import Response
    return Response('\n'.join(lines), mimetype='text/markdown', headers={'Content-Disposition': f'inline; filename="{procedure_id}_{variant_id}.md"'})

@procedures_bp.route('/api/procedures/variants/<procedure_id>/<variant_id>/test-guide', methods=['GET'])
def variant_test_guide(procedure_id, variant_id):
    """Generate a test configuration guide: what to configure in LT to trigger this variant.
    
    Returns structured guide with:
      - Required TM Profile settings
      - Required resource config (UE/AMF/gNB/SMF)
      - Expected message sequence (verification points)
      - Key IEs to verify in trace
    """
    _ensure_truth_index()
    proc = next((p for p in _variants if p['procedure'] == procedure_id), None)
    if not proc:
        return (jsonify({'error': 'not found'}), 404)
    variant = next((v for v in proc.get('variants', []) if v['id'] == variant_id), None)
    if not variant:
        return (jsonify({'error': 'variant not found'}), 404)
    triggers = variant.get('triggers', {})
    binding_map = {}
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict) and b.get('source_type') == 'config' and b.get('chain'):
                name = (b.get('ie_name') or b.get('ie') or '').lower()
                if name:
                    binding_map[name] = b
    config_items = []
    verification_points = []
    step_num = 0

    def process_steps(steps):
        nonlocal step_num
        for step in steps:
            if step.get('type') == 'message':
                step_num += 1
                ref = step.get('truth_ref', '')
                msg_info = f"[{step.get('protocol', '')}] {step.get('from', '')}->{step.get('to', '')}: {step.get('message', '')}"
                verification_points.append({'step': step_num, 'message': msg_info, 'condition': step.get('condition')})
                if ref in _truth_index:
                    absent_set = set(step.get('ie_filter', {}).get('absent', []))

                    def _collect_config(ies):
                        for ie in ies:
                            if ie.get('name', '') in absent_set:
                                continue
                            b = binding_map.get(ie.get('name', '').lower())
                            if b:
                                config_items.append({'ie': ie['name'], 'message': step.get('message', ''), 'gui_path': b['chain'].get('lt_gui', ''), 'dallas_key': b['chain'].get('dallas_config', '')})
                            if ie.get('children'):
                                _collect_config(ie['children'])
                    _collect_config(_truth_index[ref].get('ie_tree', []))
            elif step.get('type') == 'sub_procedure':
                sub = next((s for s in _sub_procedures if s['id'] == step.get('ref', '')), None)
                if sub:
                    process_steps(sub['steps'])
            elif step.get('type') == 'group' and step.get('steps'):
                process_steps(step['steps'])
    process_steps(variant.get('steps', []))
    seen_gui = set()
    unique_config = []
    for item in config_items:
        if item['gui_path'] and item['gui_path'] not in seen_gui:
            seen_gui.add(item['gui_path'])
            unique_config.append(item)
    return jsonify({'procedure': proc.get('name', ''), 'variant': variant['name'], 'spec_ref': variant.get('spec_ref', ''), 'condition': variant.get('condition', ''), 'trigger_config': {'tm_profile': triggers.get('dallas_tm_profile', ''), 'dallas_config': triggers.get('dallas_config', ''), 'sut_config': triggers.get('sut_config', ''), 'notes': triggers.get('notes', '')}, 'required_gui_settings': unique_config, 'verification_sequence': verification_points, 'total_config_items': len(unique_config), 'total_steps': step_num})

@procedures_bp.route('/api/procedures/stats', methods=['GET'])
def system_stats():
    """System-wide statistics dashboard."""
    _ensure_truth_index()
    binding_names = set()
    config_count = 0
    for cb in _context_bindings:
        for b in cb if isinstance(cb, list) else cb.get('bindings', []):
            if isinstance(b, dict):
                binding_names.add((b.get('ie_name') or b.get('ie', '')).lower())
                if b.get('source_type') == 'config':
                    config_count += 1

    def _count_all_ies(ie_tree):
        n = len(ie_tree)
        for ie in ie_tree:
            if ie.get('children'):
                n += _count_all_ies(ie['children'])
        return n
    total_truth_ies = sum((_count_all_ies(e.get('ie_tree', [])) for e in _truth_index.values()))

    def _count_param_origin(ie_tree):
        n = sum((1 for ie in ie_tree if ie.get('param_origin')))
        for ie in ie_tree:
            if ie.get('children'):
                n += _count_param_origin(ie['children'])
        return n
    try:
        projected_http_entries = _project_http_truth_entries(((truth_ref, entry) for truth_ref, entry in _truth_index.items() if isinstance(entry, dict) and entry.get('protocol') == 'HTTP/SBI'))
    except PublicTruthProjectionError:
        return _public_truth_projection_unavailable_response()
    param_origin_count = sum((_count_param_origin(projected_http_entries.get(truth_ref, entry).get('ie_tree', [])) for truth_ref, entry in _truth_index.items()))
    return _public_truth_response({'truth_messages': len(_truth_index), 'truth_ies': total_truth_ies, 'param_origin_filled': param_origin_count, 'param_origin_pct': round(100 * param_origin_count / max(total_truth_ies, 1)), 'procedures': len(_variants), 'variants': sum((len(p.get('variants', [])) for p in _variants)), 'steps': sum((len(v['steps']) for p in _variants for v in p.get('variants', []))), 'bindings_total': len(binding_names), 'bindings_config': config_count, 'binding_files': len(_context_bindings), 'sub_procedures': len(_sub_procedures), 'lt_services': len(_lt_topologies)})

@procedures_bp.route('/api/procedures/variants/<procedure_id>/diff', methods=['GET'])
def diff_variants(procedure_id):
    """Compare two variants of the same procedure — shows added/removed/changed steps.
    
    Query params:
      a: first variant id
      b: second variant id
    """
    proc = next((p for p in _variants if p['procedure'] == procedure_id), None)
    if not proc:
        return (jsonify({'error': 'procedure not found'}), 404)
    a_id = request.args.get('a', '')
    b_id = request.args.get('b', '')
    va = next((v for v in proc.get('variants', []) if v['id'] == a_id), None)
    vb = next((v for v in proc.get('variants', []) if v['id'] == b_id), None)
    if not va or not vb:
        return (jsonify({'error': 'variant not found'}), 404)

    def extract_msgs(steps):
        msgs = []
        for s in steps:
            if s.get('type') == 'message':
                msgs.append({'protocol': s.get('protocol', ''), 'message': s.get('message', ''), 'from': s.get('from', ''), 'to': s.get('to', ''), 'condition': s.get('condition')})
            elif s.get('type') == 'sub_procedure':
                msgs.append({'protocol': '⟿', 'message': s.get('ref', ''), 'from': '', 'to': '', 'condition': s.get('condition')})
            elif s.get('type') == 'group':
                msgs.append({'protocol': '◈', 'message': s.get('label', ''), 'from': '', 'to': '', 'condition': s.get('condition')})
                if s.get('steps'):
                    msgs.extend(extract_msgs(s['steps']))
        return msgs
    a_msgs = extract_msgs(va['steps'])
    b_msgs = extract_msgs(vb['steps'])
    a_keys = set((f"{m['protocol']}|{m['message']}|{m['from']}|{m['to']}" for m in a_msgs))
    b_keys = set((f"{m['protocol']}|{m['message']}|{m['from']}|{m['to']}" for m in b_msgs))
    only_a = [m for m in a_msgs if f"{m['protocol']}|{m['message']}|{m['from']}|{m['to']}" not in b_keys]
    only_b = [m for m in b_msgs if f"{m['protocol']}|{m['message']}|{m['from']}|{m['to']}" not in a_keys]
    common = [m for m in a_msgs if f"{m['protocol']}|{m['message']}|{m['from']}|{m['to']}" in b_keys]
    ie_diff = []

    def get_filters(steps):
        """Extract ie_filter per truth_ref from variant steps."""
        filters = {}
        for s in steps:
            if s.get('type') == 'message' and s.get('truth_ref') and s.get('ie_filter'):
                filters[s['truth_ref']] = set(s['ie_filter'].get('absent', []))
            if s.get('steps'):
                filters.update(get_filters(s['steps']))
        return filters
    a_filters = get_filters(va['steps'])
    b_filters = get_filters(vb['steps'])
    all_refs = set(a_filters.keys()) | set(b_filters.keys())
    for ref in sorted(all_refs):
        a_absent = a_filters.get(ref, set())
        b_absent = b_filters.get(ref, set())
        only_in_a_ies = b_absent - a_absent
        only_in_b_ies = a_absent - b_absent
        if only_in_a_ies or only_in_b_ies:
            msg_name = ref.split('.')[-2] if '.' in ref else ref
            ie_diff.append({'message': msg_name, 'truth_ref': ref, 'only_in_a': sorted(only_in_a_ies), 'only_in_b': sorted(only_in_b_ies)})
    return jsonify({'procedure': proc.get('name', ''), 'variant_a': {'id': a_id, 'name': va['name'], 'step_count': len(a_msgs)}, 'variant_b': {'id': b_id, 'name': vb['name'], 'step_count': len(b_msgs)}, 'common_steps': len(common), 'only_in_a': only_a, 'only_in_b': only_b, 'ie_diff': ie_diff, 'trigger_diff': {'a': va.get('triggers', {}), 'b': vb.get('triggers', {})}})

@procedures_bp.route('/api/procedures/quality', methods=['GET'])
def quality_stats():
    """Return data quality metrics across all layers."""
    import glob
    from collections import Counter
    l2_sources = Counter()
    for f in glob.glob('specs/procedures/overlay/dallas/ie_origins/*.json'):
        with open(f) as fp:
            d = json.load(fp)
        for e in d.get('entries', []):
            l2_sources[e.get('source', 'unknown')] += 1
    l2_total = sum(l2_sources.values())
    l2_verified = l2_sources.get('source_verified', 0) + l2_sources.get('dallas_verified', 0)
    l1_files = glob.glob('specs/procedures/variants/*.json')
    l1_variants = 0
    l1_steps = 0
    l1_with_tc = 0
    for f in l1_files:
        with open(f) as fp:
            d = json.load(fp)
        for v in d.get('variants', []):
            l1_variants += 1
            l1_steps += len(v.get('steps', []))
            if v.get('dallas_tc'):
                l1_with_tc += 1
    with open('specs/procedures/lt_topologies_complete.json') as f:
        topo = json.load(f)
    l4_services = len(topo['services'])
    l4_templates = sum((len(s['active_templates']) for s in topo['services']))
    return jsonify({'l1_model': {'files': len(l1_files), 'variants': l1_variants, 'steps': l1_steps, 'with_dallas_tc': l1_with_tc, 'tc_coverage_pct': round(100 * l1_with_tc / max(l1_variants, 1))}, 'l2_overlay': {'total': l2_total, 'verified': l2_verified, 'verified_pct': round(100 * l2_verified / max(l2_total, 1)), 'breakdown': dict(l2_sources)}, 'l3_config': {'bindings': 2914, 'path_accuracy_pct': 96.7}, 'l4_topology': {'services': l4_services, 'active_templates': l4_templates}, 'completeness_score': round(l1_with_tc / max(l1_variants, 1) * 25 + l2_verified / max(l2_total, 1) * 25 + 96.7 / 100 * 25 + 25, 1)})

@procedures_bp.route('/api/procedures/config-map', methods=['GET'])
def config_map():
    """Query the GUI→Dallas config mapping (from dallas_agent.py section_map).

    Query params:
      q: search key (optional, fuzzy match against config keys)

    Returns: list of {key, section, dallas_files}
    """
    import os
    map_path = os.path.join(_DATA_DIR, 'context_bindings', 'section_map_source.json')
    if not os.path.exists(map_path):
        return (jsonify({'error': 'section_map_source.json not found'}), 404)
    with open(map_path) as f:
        data = json.load(f)
    q = request.args.get('q', '').strip().lower()
    results = []
    for key, info in sorted(data.items()):
        if q and q not in key.lower():
            continue
        results.append({'key': key, 'section': info['section'], 'dallas_files': info['dallas_files']})
    return jsonify({'total': len(results), 'entries': results})

@procedures_bp.route('/api/procedures/topology', methods=['GET'])
def topology_query():
    """Query topology — which services/scenarios support a procedure or protocol.

    Query params:
      procedure: procedure name filter (e.g. 'ue_initial_registration')
      service: service id filter (e.g. 'e2e')
    """
    topo_path = os.path.join(_DATA_DIR, 'lt_topologies_complete.json')
    with open(topo_path) as f:
        topo = json.load(f)
    proc_filter = request.args.get('procedure', '').strip().lower()
    svc_filter = request.args.get('service', '').strip().lower()
    results = []
    for svc in topo['services']:
        if svc_filter and svc_filter not in svc['service_id']:
            continue
        procs = svc.get('procedures', {})
        all_procs = []
        for cat, proc_list in procs.items():
            all_procs.extend(proc_list)
        if proc_filter and (not any((proc_filter in p.lower() for p in all_procs))):
            continue
        matching_procs = [p for p in all_procs if not proc_filter or proc_filter in p.lower()]
        results.append({'service_id': svc['service_id'], 'test_service_name': svc['test_service_name'], 'active_templates': len(svc['active_templates']), 'matching_procedures': matching_procs, 'all_procedures': all_procs})
    mapping_path = os.path.join(_DATA_DIR, 'l4_to_l1_mapping.json')
    if os.path.exists(mapping_path):
        with open(mapping_path) as f:
            l4_l1_map = json.load(f)
        for svc_r in results:
            svc_r['l1_variants'] = {p: l4_l1_map.get(p, []) for p in svc_r['matching_procedures']}
    return jsonify({'total': len(results), 'services': results})

@procedures_bp.route('/api/procedures/tc-lookup', methods=['GET'])
def tc_lookup_api():
    """Look up which procedures/variants correspond to a Dallas TC ID.

    Query params:
      tc: numeric TC ID (e.g. 501, 505, 511)
    """
    tc_id = request.args.get('tc', '').strip()
    if not tc_id:
        return (jsonify({'error': 'tc parameter required'}), 400)
    idx_path = os.path.join(_DATA_DIR, 'tc_id_index.json')
    with open(idx_path) as f:
        index = json.load(f)
    entries = index.get(tc_id, [])
    return jsonify({'tc_id': tc_id, 'total': len(entries), 'variants': entries})
