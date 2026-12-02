"""Measures computed from synthetic event streams whose answers are known.

Run from the app folder:  .venv\\Scripts\\python.exe -m unittest discover -s tests -t .
"""

import unittest

from app import agent, analytics

# An invented paper: two text sections and one figure cited by paragraph p2.
PAPER = {
    'id': 'toy', 'title': 'Toy',
    'sections': [
        {'id': 's1', 'title': '1 Intro', 'level': 1, 'parent': None, 'category': 'introduction', 'first_block': 'b1'},
        {'id': 's2', 'title': '2 Method', 'level': 1, 'parent': None, 'category': 'method', 'first_block': 'b3'},
    ],
    'blocks': [
        {'id': 'b1', 'type': 'paragraph', 'section': 's1', 'words': 100, 'refs': []},
        {'id': 'b2', 'type': 'paragraph', 'section': 's1', 'words': 100, 'refs': []},
        {'id': 'b3', 'type': 'paragraph', 'section': 's2', 'words': 100,
         'refs': [{'target': 'b5', 'kind': 'figure'}]},
        {'id': 'b4', 'type': 'paragraph', 'section': 's2', 'words': 100, 'refs': []},
        {'id': 'b5', 'type': 'figure', 'section': 's2', 'label': 'Figure 1', 'words': 20, 'refs': []},
    ],
}


class Stream:
    """Build events with a running clock (ms)."""

    def __init__(self, session='s', t=1_000_000):
        self.t, self.seq, self.session, self.events, self.cur = t, 0, session, [], None

    def ev(self, typ, block=None, after=0, **data):
        self.t += after
        self.seq += 1
        self.events.append({'session_id': self.session, 'seq': self.seq, 't_client': self.t, 'type': typ,
                            'block_id': block, 'data': data})

    def go(self, block, after, method='key'):
        idx = {b['id']: i for i, b in enumerate(PAPER['blocks'])}
        d = idx[block] - idx[self.cur] if self.cur else 0
        self.ev('focus', block, after, method=method, distance=d,
                dir='forward' if d > 0 else 'backward' if d < 0 else 'none')
        self.cur = block


def cross_reading():
    """Read b1..b3, go to the figure and back twice, pass quickly through b4."""
    s = Stream()
    s.ev('session_start')
    s.go('b1', 0, 'start')
    s.go('b2', 20000)
    s.go('b3', 20000)
    s.go('b4', 10000, 'wheel')       # passing through: 300 ms
    s.go('b5', 300, 'wheel')
    s.ev('figure_open', 'b5', 1000)
    s.ev('zoom', 'b5', 2000, target='figure', **{'from': 1, 'to': 2})
    s.ev('figure_close', 'b5', 5000)
    s.go('b3', 2000, 'click')
    s.go('b5', 15000, 'ref')
    s.go('b3', 8000, 'back')
    s.ev('visibility', 'b3', 5000, state='hidden')
    s.ev('visibility', 'b3', 120000, state='visible')
    s.go('b4', 4000)                 # first interaction 4 s after returning
    s.ev('session_end', 'b4', 10000, reason='test')
    return s.events


class Measures(unittest.TestCase):
    def setUp(self):
        self.r = analytics.analyse(cross_reading(), PAPER)
        self.s = self.r['summary']

    def test_passing_through_is_not_a_settled_visit(self):
        settled = [v['block'] for v in self.r['settled']]
        self.assertEqual(settled, ['b1', 'b2', 'b3', 'b5', 'b3', 'b5', 'b3', 'b4'])
        self.assertEqual(self.s['block_transitions'], 8)      # every focus change, start excluded

    def test_text_figure_transitions_and_citation(self):
        self.assertEqual(self.s['text_to_figure'], 2)
        self.assertEqual(self.s['text_to_figure_cited'], 2)   # b3 cites b5 both times
        self.assertEqual(self.s['figure_to_text'], 2)
        self.assertEqual(self.s['figure_to_text_cited'], 2)
        self.assertEqual(self.s['figure_revisits'], 1)

    def test_cross_reference_episode(self):
        eps = [e for e in self.r['episodes'] if e['kind'] == 'cross_reference']
        self.assertEqual(len(eps), 1)
        self.assertEqual(eps[0]['figure'], 'b5')
        self.assertEqual(eps[0]['returns'], 1)
        self.assertEqual(eps[0]['text_cites_figure'], ['b3'])

    def test_hidden_time_is_not_dwell(self):
        # b3 after the second return: 5 s visible, 120 s hidden, 4 s visible -> 9 s active
        last_b3 = [v for v in self.r['visits'] if v['block'] == 'b3'][-1]
        self.assertAlmostEqual(last_b3['active_ms'], 9000)

    def test_zoom_and_viewer(self):
        self.assertEqual(self.s['zoom_ops_figure'], 1)
        self.assertEqual(self.s['zoom_magnitude_figure'], 1.0)   # log2(2/1)
        fig = next(f for f in self.r['figures'] if f['block'] == 'b5')
        self.assertEqual(fig['viewer_ms'], 7000)          # opened 2 s + 5 s
        self.assertEqual(fig['zoom_ops'], 1)
        self.assertEqual(fig['visits'], 2)

    def test_pause_and_resumption(self):
        self.assertEqual(self.s['pauses'], 1)                 # 129 s between interactions > 60 s
        returned = [r for r in self.r['resumptions'] if r['why'] == 'return']
        self.assertEqual(returned[0]['latency_ms'], 4000)

    def test_category_dwell(self):
        self.assertGreater(self.r['dwell']['category']['method'], self.r['dwell']['category']['introduction'])
        override = analytics.analyse(cross_reading(), PAPER, category_overrides={'s1': 'method'})
        self.assertNotIn('introduction', override['dwell']['category'])

    def test_parameters_change_results(self):
        strict = analytics.analyse(cross_reading(), PAPER, {'settle_ms': 0})
        self.assertIn('b4', [v['block'] for v in strict['settled']][:5])

    def test_session_switch_closes_visit(self):
        s = Stream(session='one')
        s.ev('session_start')
        s.go('b1', 0, 'start')
        s.go('b2', 5000)
        s2 = Stream(session='two', t=s.t + 3_600_000)
        s2.cur = 'b2'
        s2.ev('session_start')
        s2.go('b2', 0, 'restore')
        s2.go('b3', 7000)
        r = analytics.analyse(s.events + s2.events, PAPER)
        self.assertEqual(r['summary']['sessions'], 2)
        self.assertLess(r['summary']['active_min'], 1)        # the hour between sittings is not reading


class AgentChecks(unittest.TestCase):
    def test_ids_are_checked_and_retried(self):
        r = analytics.analyse(cross_reading(), PAPER)
        payload = agent.build_input(r, PAPER, [], {})
        eid = payload['episodes'][0]['id']
        calls = []

        def asker(prompt, payload, extra=''):
            calls.append(extra)
            ids = [eid] if extra else ['E404']
            return 'stub', {'pattern_summary': '', 'traits': [{'trait': 't', 'description': '', 'episode_ids': ids,
                                                               'block_ids': ['b3'], 'metrics': ['revisits']}],
                            'text_figure_behaviour': '', 'possible_difficulties': [],
                            'interview_probes': [{'question': 'q', 'episode_id': eid, 'block_ids': ['b5'], 'why': ''}],
                            'caveats': []}
        note = agent.characterise(r, PAPER, [], {}, asker=asker)
        self.assertEqual(len(calls), 2)
        self.assertIn('E404', calls[1])
        self.assertEqual(note['status'], 'ok')

    def test_unknown_metric_is_a_problem(self):
        payload = {'episodes': [{'id': 'E1'}], 'blocks': [{'id': 'b1'}], 'metrics': {'revisits': 1}}
        note = {'pattern_summary': '', 'traits': [{'metrics': ['invented_metric']}], 'text_figure_behaviour': '',
                'possible_difficulties': [], 'interview_probes': [], 'caveats': []}
        self.assertTrue(any('invented_metric' in p for p in agent.check(note, payload)))


if __name__ == '__main__':
    unittest.main()
