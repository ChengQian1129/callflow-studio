import unittest

from utils.capture_import_sessions import build_sip_sessions


CALLER = ('192.0.2.10', '5060')
CALLEE = ('192.0.2.20', '5070')


def message(frame, method, *, status=None, scope=('1', '0'), cseq='1', call='test-call',
            from_tag='caller', to_tag='callee', transport='UDP', source=CALLER, target=CALLEE):
    branch = 'answer-ack' if method == 'ACK' else 'invite'
    sip = {'method': method, 'cseq': cseq}
    if method == 'INVITE':
        sip['transactionId'] = 'f1'
    if status:
        sip['status'] = status
        source, target = target, source
    return {
        'id': f'f{frame}', 'sip': sip, 'transport': transport,
        'src': source[0], 'src_port': source[1], 'dst': target[0], 'dst_port': target[1],
        'sourceKey': '|'.join(source), 'targetKey': '|'.join(target),
        'order': (frame, 0), 'timestamp': str(frame), 'packetLocations': [{'frame': frame}],
        'nodeParticipants': {'source': {'label': source[0]}, 'target': {'label': target[0]}},
        '_sipSession': {
            'key': (scope, branch, 'example.test', '5060', call, cseq, method, from_tag),
            'from': (from_tag, 'sip:caller@example.test'), 'to': (to_tag, 'sip:callee@example.test'),
            'uri': 'sip:callee@example.test', 'vias': ((branch, 'example.test', '5060'),),
            'credentials': False,
            'statusFieldId': f'frame-{frame}.sip.status' if status else None,
        },
    }


def connected_result(*observations):
    invite = message(1, 'INVITE', to_tag='')
    sessions = build_sip_sessions([invite, *observations])
    result, = (session['results']['connected'] for session in sessions if session['id'] == invite['id'])
    return result


class SipAcknowledgementEvidenceTest(unittest.TestCase):
    def test_first_same_hop_ack_has_its_own_frame(self):
        result = connected_result(message(2, 'INVITE', status='200'), message(3, 'ACK'), message(4, 'ACK'))
        self.assertEqual(result['frame'], 2)
        self.assertEqual(result['acknowledgement'], {
            'frame': 3, 'messageId': 'f3', 'sender': CALLER[0], 'recipient': CALLEE[0],
        })

    def test_uncorrelated_observations_preserve_the_answer(self):
        for mismatch in ({'scope': ('1', '1')}, {'scope': ('2', '0')}, {'call': 'other-call'},
                         {'cseq': '2'}, {'to_tag': 'other-branch'}, {'from_tag': 'other-caller'},
                         {'source': (CALLER[0], '5061')}, {'target': (CALLEE[0], '5071')},
                         {'source': CALLEE, 'target': CALLER}, {'transport': 'TCP'}):
            with self.subTest(mismatch=mismatch):
                result = connected_result(message(2, 'INVITE', status='200'), message(3, 'ACK', **mismatch))
                self.assertEqual(result['frame'], 2)
                self.assertNotIn('acknowledgement', result)

    def test_ack_before_answer_does_not_supply_evidence(self):
        result = connected_result(message(2, 'ACK'), message(3, 'INVITE', status='200'))
        self.assertEqual(result['frame'], 3)
        self.assertNotIn('acknowledgement', result)

    def test_repeated_answer_reuses_the_same_confirmation(self):
        result = connected_result(message(2, 'INVITE', status='200'), message(3, 'INVITE', status='200'), message(4, 'ACK'))
        self.assertEqual(result['frame'], 2)
        self.assertEqual(result['acknowledgement']['frame'], 4)

    def test_ack_after_conflicting_final_response_is_ambiguous(self):
        result = connected_result(message(2, 'INVITE', status='200'), message(3, 'INVITE', status='486'), message(4, 'ACK'))
        self.assertEqual(result['frame'], 2)
        self.assertNotIn('acknowledgement', result)

    def test_different_fork_does_not_hide_ack_evidence(self):
        result = connected_result(message(2, 'INVITE', status='200'),
                                  message(3, 'INVITE', status='486', to_tag='rejected-fork'), message(4, 'ACK'))
        self.assertEqual(result['acknowledgement']['frame'], 4)

    def test_ack_before_conflicting_response_remains_observed(self):
        result = connected_result(message(2, 'INVITE', status='200'), message(3, 'ACK'), message(4, 'INVITE', status='486'))
        self.assertEqual(result['acknowledgement']['frame'], 3)
