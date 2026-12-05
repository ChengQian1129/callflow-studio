"""Project decoder TCP diagnostics with the fields that support them."""

DIAGNOSTICS = {
    'fast_retransmission': ('Suspected fast retransmission', ('rto', 'rto_frame')),
    'spurious_retransmission': ('Suspected spurious retransmission', ('rto', 'rto_frame')),
    'retransmission': ('Suspected retransmission', ('rto', 'rto_frame')),
    'out_of_order': ('Segment observed out of order', ()),
    'lost_segment': ('Previous segment absent from capture', ()),
    'duplicate_ack': ('Duplicate ACK', ('duplicate_ack_num', 'duplicate_ack_frame')),
    'zero_window': ('Zero receive window', ('bytes_in_flight',)),
    'window_full': ('Receive window full', ('bytes_in_flight',)),
    'window_update': ('Receive window update', ()),
    'keep_alive': ('TCP keep-alive', ()),
    'keep_alive_ack': ('TCP keep-alive acknowledgement', ()),
}

SEQUENCE_FIELDS = ('tcp.seq', 'tcp.seq_raw')
ACK_FIELDS = ('tcp.ack', 'tcp.ack_raw')
CONTEXT_FIELDS = {
    'fast_retransmission': (*SEQUENCE_FIELDS, 'tcp.len'),
    'spurious_retransmission': SEQUENCE_FIELDS,
    'retransmission': (*SEQUENCE_FIELDS, 'tcp.len'),
    'out_of_order': SEQUENCE_FIELDS,
    'duplicate_ack': ACK_FIELDS,
    'keep_alive': SEQUENCE_FIELDS,
    'keep_alive_ack': ACK_FIELDS,
    'zero_window': ('frame.time_delta',),
    'window_update': ('tcp.window_size',),
}
SYN_FIELDS = ('tcp.options.mss_val', 'tcp.options.wscale', 'tcp.window_size_value')
SYN_ACK_FIELDS = (*SYN_FIELDS, 'tcp.analysis.initial_rtt', 'ip.ttl', 'ipv6.hlim',
                  'frame.time_delta', 'frame.time_relative')


def tcp_context(packet, tcp, selectors):
    if not selectors:
        return []
    network = next((layer for layer in packet.iter('proto') if layer.get('name') in ('ip', 'ipv6')), None)
    frame = packet.find('proto[@name="frame"]')
    nodes = {}
    for scope in (layer for layer in (tcp, frame, network) if layer is not None):
        for node in scope.iter('field'):
            if node.get('name') in selectors:
                nodes.setdefault(node.get('name'), []).append(node)
    return [nodes[name][0] for name in selectors if len(nodes.get(name, ())) == 1]


def tcp_diagnostics(tcp, *, packet=None):
    prefix = 'tcp.analysis.'
    analysis = tcp.find('field[@name="tcp.analysis"]')
    if analysis is None:
        return []
    nodes = {node.get('name'): node for node in analysis.iter('field')}
    rows = []
    for selector, (title, parameters) in DIAGNOSTICS.items():
        witness = nodes.get(prefix + selector)
        if witness is not None:
            supporting = [nodes[prefix + name] for name in parameters if prefix + name in nodes]
            if packet is not None:
                supporting.extend(tcp_context(packet, tcp, CONTEXT_FIELDS.get(selector, ())))
            rows.append((title, witness, supporting))
    return rows


def project_tcp_parameters(node_ids, parameters):
    return [{'text': node.get('showname') or node.get('show'), 'fieldIds': [node_ids[node]]}
            for node in parameters if node.get('showname') or node.get('show')]


def project_tcp_diagnostic(frame, node_ids, diagnostic):
    title, witness, parameters = diagnostic
    return {
        'rule': 0, 'frame': frame, 'title': title, 'fieldId': node_ids[witness], 'hidden': False,
        'bookmark': True, 'style': '', 'category': 'TCP diagnostic',
        'parameters': project_tcp_parameters(node_ids, parameters),
        'remarks': [],
    }
