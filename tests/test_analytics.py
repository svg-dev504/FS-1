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
    """Build events with a running clock (ms). Pages: 1 = b1-b2, 2 = b3-b4 (b3 cites
    the figure), 3 = b5 (the figure)."""

    RANGES = {1: [0, 1], 2: [2, 3], 3: [4, 4]}

    def __init__(self, session='s', t=1_000_000):
        self.t, self.seq, self.session, self.events, self.cur = t, 0, session, [], None

    def ev(self, typ, block=None, after=0, **data):
        self.t += after
        self.seq += 1
        self.events.append({'session_id': self.session, 'seq': self.seq, 't_client': self.t, 'type': typ,
                            'block_id': block, 'data': data})

    def page(self, n, after, method='key'):
        d = n - self.cur if self.cur else 0
        first = PAPER['blocks'][self.RANGES[n][0]]['id']
        self.ev('page', first, after, page=n, method=method, distance=d, n_pages=3, range=self.RANGES[n],
                dir='forward' if d > 0 else 'backward' if d < 0 else 'none',
                **({'from': self.cur} if self.cur else {'from': None}))
        self.cur = n


def cross_reading():
    """Read pages 1-2, go to the figure page and back twice, flip quickly once."""
    s = Stream()
    s.ev('session_start', tz=330)
    s.page(1, 0, 'start')
    s.page(2, 40000)
    s.page(3, 30000)                 # text -> figure (page 2 mentions it)
    s.ev('figure_open', 'b5', 1000)
    s.ev('zoom', 'b5', 2000, target='figure', **{'from': 1, 'to': 2})
    s.ev('figure_close', 'b5', 5000)
    s.page(2, 2000, 'button')        # figure -> text
    s.page(3, 15000, 'wheel')        # back to the figure again: a return
    s.page(2, 8000)
    s.page(1, 300)                   # flipping through: 300 ms on page 2... then page 1
    s.ev('visibility', None, 5000, state='hidden')
    s.ev('visibility', None, 120000, state='visible')
    s.ev('scroll', 'b1', 4000, dy=200, dist=260, n=3)   # first interaction 4 s after returning
    s.ev('zoom', 'b1', 1000, target='page', **{'from': 1, 'to': 1.25})
    s.ev('session_end', 'b1', 10000, reason='close')
    return s.events


class Measures(unittest.TestCase):
    def setUp(self):
        self.r = analytics.analyse(cross_reading(), PAPER)
        self.s = self.r['summary']

    def test_page_turns(self):
        self.assertEqual(self.s['page_turns'], 6)           # every turn, start excluded
        self.assertEqual(self.s['backward_turns'], 3)
        self.assertEqual(self.s['forward_turns'], 3)
        self.assertEqual(self.s['nav_key'], 4)
        self.assertEqual(self.s['n_pages'], 3)

    def test_settled_sequence_and_revisits(self):
        self.assertEqual(self.s['page_sequence'], '1 2 3 2 3 1')   # the 300 ms on page 2 is a flip, not a visit
        self.assertEqual(self.s['page_revisits'], 3)
        self.assertEqual(self.s['coverage'], 1.0)

    def test_text_figure_transitions(self):
        self.assertEqual(self.s['text_to_figure'], 2)
        self.assertEqual(self.s['figure_to_text'], 1)          # 3 -> 1 is not to a page mentioning it
        self.assertEqual(self.s['figure_revisits'], 1)
        self.assertEqual(self.s['crossref_returns'], 1)
        eps = [e for e in self.r['episodes'] if e['kind'] == 'cross_reference']
        self.assertEqual((eps[0]['figure'], eps[0]['text_page'], eps[0]['figure_page']), ('b5', 2, 3))

    def test_hidden_time_is_not_reading(self):
        # page 1 at the end: 5 s visible, 120 s hidden, 4 + 1 + 10 s visible -> 20 s
        self.assertAlmostEqual(self.r['visits'][-1]['active_ms'], 20000)
        self.assertAlmostEqual(self.r['dwell']['page'][1], 60000)     # 40 s at the start + 20 s

    def test_zoom_scroll_and_viewer(self):
        self.assertEqual(self.s['zoom_ops_figure'], 1)
        self.assertEqual(self.s['zoom_magnitude_figure'], 1.0)   # log2(2/1)
        self.assertEqual(self.s['zoom_ops_page'], 1)
        self.assertEqual(self.s['scroll_px'], 260)
        fig = next(f for f in self.r['figures'] if f['block'] == 'b5')
        self.assertEqual(fig['viewer_ms'], 7000)
        self.assertEqual(fig['pages'], [3])
        self.assertEqual(fig['cited_on'], [2])
        self.assertEqual(fig['visits'], 2)

    def test_return_to_tab_is_a_resumption(self):
        returned = [r for r in self.r['resumptions'] if r['why'] == 'return']
        self.assertEqual(returned[0]['latency_ms'], 4000)
        self.assertEqual(self.s['pauses'], 1)                 # 129 s without input > 120 s

    def test_parameters_change_results(self):
        strict = analytics.analyse(cross_reading(), PAPER, {'settle_ms': 0})
        self.assertEqual(strict['summary']['page_sequence'], '1 2 3 2 3 2 1')

    def test_sittings_breaks_and_days(self):
        s = Stream(session='one', t=1_700_000_000_000)
        s.ev('session_start', tz=60)
        s.page(1, 0, 'start')
        s.page(2, 50000)
        s.ev('session_end', 'b3', 20000, reason='close')
        s2 = Stream(session='two', t=s.t + 20 * 3_600_000)       # 20 h later: the next day
        s2.cur = 2
        s2.ev('session_start', tz=60)
        s2.page(2, 0, 'restore')
        s2.page(3, 7000)                                          # first action 7 s after opening again
        s2.ev('session_end', 'b5', 9000, reason='finish')
        s2.ev('paper_finish', 'b5', 0)
        r = analytics.analyse(s.events + s2.events, PAPER)
        S = r['summary']
        self.assertEqual((S['sittings'], S['days'], S['same_day'], S['breaks']), (2, 2, False, 1))
        self.assertEqual(S['break_total_min'], 1200.0)
        self.assertEqual(S['median_resumption_s'], 7.0)
        self.assertLess(S['active_min'], 2)                     # the day between sittings is not reading
        self.assertEqual(S['page_revisits'], 0)                 # picking up on the same page is not a return
        self.assertTrue(S['finished'])
        brk = next(e for e in r['episodes'] if e['kind'] == 'break')
        self.assertEqual((brk['from_page'], brk['to_page'], brk['resume_latency_ms']), (2, 2, 7000))
        self.assertEqual([x['date'] for x in r['sittings']], ['2023-11-14', '2023-11-15'])

    def test_passages_and_sections(self):
        """Focused reading within pages: b1 -> b2 (wheel), turn to page 2 (b3),
        back up to b2 (re-read), on to b3, b4, quick glance at b3."""
        s = Stream()

        def focus(block, frm, after, method, via=None, d=1):
            s.ev('focus', block, after, method=method, via=via, distance=d, dir='forward' if d > 0 else 'backward' if d < 0 else 'none',
                 section=next(b['section'] for b in PAPER['blocks'] if b['id'] == block), **{'from': frm})
        s.ev('session_start', tz=0)
        s.page(1, 0, 'start')
        focus('b1', None, 0, 'start', 'page', 0)
        focus('b2', 'b1', 10000, 'wheel')                 # 10 s on b1
        s.page(2, 20000, 'wheel')                          # 20 s on b2
        focus('b3', 'b2', 0, 'wheel', 'page')
        s.page(1, 5000, 'key')                             # 5 s on b3, back a page
        focus('b2', 'b3', 0, 'key', 'page', -1)
        s.page(2, 8000, 'key')                             # 8 s re-reading b2
        focus('b3', 'b2', 0, 'key', 'page')
        focus('b4', 'b3', 12000, 'key')                    # 12 s on b3
        focus('b3', 'b4', 30000, 'key', d=-1)              # 30 s on b4
        focus('b4', 'b3', 500, 'click')                    # 0.5 s glance at b3: not a re-read
        s.ev('session_end', 'b4', 6000, reason='close')    # 6 s more on b4
        r = analytics.analyse(s.events, PAPER)
        S = r['summary']
        self.assertEqual(r['dwell']['block'], {'b1': 10000, 'b2': 28000, 'b3': 17500, 'b4': 36000})
        self.assertEqual((S['passage_moves'], S['passage_back'], S['within_page_moves']), (7, 2, 4))
        self.assertEqual((S['passage_rereads'], S['passages_reread'], S['passages_read']), (2, 2, 4))  # b2 and b3 read again
        self.assertEqual(S['top_section'], '2 Method')
        secs = {x['section']: x for x in r['sections']}
        self.assertEqual((secs['s1']['active_ms'], secs['s2']['active_ms']), (38000, 53500))
        self.assertEqual((secs['s1']['rereads'], secs['s2']['passages'], secs['s2']['passages_read']), (1, 3, 2))
        b2 = next(x for x in r['passages'] if x['block'] == 'b2')
        self.assertEqual((b2['page'], b2['visits'], b2['rereads']), (1, 2, 1))
        self.assertEqual([v['block'] for v in r['passage_visits']], ['b1', 'b2', 'b3', 'b2', 'b3', 'b4'])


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
                                                               'block_ids': ['b5'], 'metrics': ['page_revisits']}],
                            'text_figure_behaviour': '', 'possible_difficulties': [],
                            'interview_probes': [{'question': 'q', 'episode_id': eid, 'block_ids': ['b5'], 'why': ''}],
                            'caveats': []}
        note = agent.characterise(r, PAPER, [], {}, asker=asker)
        self.assertEqual(len(calls), 2)
        self.assertIn('E404', calls[1])
        self.assertEqual(note['status'], 'ok')

    def test_unknown_metric_is_a_problem(self):
        payload = {'episodes': [{'id': 'E1'}], 'blocks': [{'id': 'b1'}], 'metrics': {'page_revisits': 1}}
        note = {'pattern_summary': '', 'traits': [{'metrics': ['invented_metric']}], 'text_figure_behaviour': '',
                'possible_difficulties': [], 'interview_probes': [], 'caveats': []}
        self.assertTrue(any('invented_metric' in p for p in agent.check(note, payload)))


if __name__ == '__main__':
    unittest.main()


class Traversal(unittest.TestCase):
    """The move-by-move log: units named by section and passage, figures by
    their label, captions as units of their own."""

    PAPER = {**PAPER, 'blocks': [dict(b, caption='Figure 1: a toy figure.') if b['type'] == 'figure' else b
                                 for b in PAPER['blocks']]}

    def focus(self, s, block, after, frm):
        s.ev('focus', block, after, method='wheel', **{'from': frm})

    def test_caption_is_split_off(self):
        p = analytics.split_captions(self.PAPER)
        self.assertEqual([b['id'] for b in p['blocks']], ['b1', 'b2', 'b3', 'b4', 'b5', 'b5:cap'])
        cap = p['blocks'][-1]
        self.assertEqual((cap['type'], cap['of'], cap['words']), ('caption', 'b5', 5))
        self.assertEqual(p['blocks'][4]['words'], 15)
        self.assertIs(analytics.split_captions(p), p)            # already split: left as it is

    def test_unit_names(self):
        names = analytics.unit_names(analytics.paper_index(self.PAPER))
        self.assertEqual([names[b]['name'] for b in ['b1', 'b2', 'b3', 'b5', 'b5:cap']],
                         ['§1 ¶1', '§1 ¶2', '§2 ¶1', 'Figure 1', 'Figure 1 caption'])

    def test_moves(self):
        s = Stream()
        s.ev('session_start', tz=0)
        s.page(1, 0, 'start')
        s.ev('focus', 'b1', 0, method='start')
        self.focus(s, 'b2', 5000, 'b1')
        s.page(2, 5000)
        self.focus(s, 'b3', 0, 'b2')
        s.page(3, 5000)
        self.focus(s, 'b5', 0, 'b3')
        self.focus(s, 'b5:cap', 5000, 'b5')
        self.focus(s, 'b5', 5000, 'b5:cap')
        self.focus(s, 'b5:cap', 5000, 'b5')
        s.page(1, 5000)
        self.focus(s, 'b1', 0, 'b5:cap')
        self.focus(s, 'b2', 500, 'b1')            # held 0.5 s: passed over, not a move
        s.ev('session_end', 'b2', 5000, reason='close')
        r = analytics.analyse(s.events, self.PAPER)
        moves = [(x['unit'], x['move'], x['page']) for x in r['moves']]
        self.assertEqual(moves, [('§1 ¶1', 'start', 1), ('§1 ¶2', 'next', 1), ('§2 ¶1', 'next', 2),
                                 ('Figure 1', 'to_figure', 3), ('Figure 1 caption', 'figure_caption', 3),
                                 ('Figure 1', 'figure_caption', 3), ('Figure 1 caption', 'figure_caption', 3),
                                 ('§1 ¶2', 'to_text', 1)])
        S = r['summary']
        self.assertEqual((S['figure_caption_switches'], S['section_changes'], S['moves']), (3, 2, 7))
        fig = next(f for f in r['figures'] if f['block'] == 'b5')
        self.assertEqual((fig['caption'], fig['caption_switches']), ('b5:cap', 3))
        self.assertTrue(S['traversal'].startswith('[p.1] §1 ¶1 → §1 ¶2 → [p.2] §2 ¶1 → [p.3] Figure 1'))
        # §2 ¶1 mentions Figure 1, so going to the figure follows a mention; §1 ¶2 does not
        self.assertEqual([x['mentioned'] for x in r['moves'] if x['move'] in ('to_figure', 'to_text')], [True, False])
        self.assertEqual((S['moves_to_figure_mentioned'], S['moves_to_text_mentioned']), (1, 0))
        # Figure 1: read twice in focus (one return), one move from a passage that mentions it, never enlarged
        self.assertEqual((fig['focus_returns'], fig['mentioned_moves'], fig['viewer_opens']), (1, 1, 0))
        self.assertEqual((S['most_returned'], S['most_returned_n'], S['most_crossref'], S['most_crossref_n']), ('Figure 1', 1, 'Figure 1', 1))
        self.assertEqual((S['most_enlarged'], S['most_enlarged_n'], S['most_enlarged_tied']), (None, 0, 0))
        self.assertEqual(S['most_returned_tied'], 1)


class OneColumn(unittest.TestCase):
    """The scrolling reader in one column: no pages, so page measures are
    empty; reading time comes from the passages in focus; picking a section in
    the list of sections is a jump."""

    def test_scrolling_and_section_jumps(self):
        s = Stream()
        s.ev('session_start', tz=0, layout='one')
        s.ev('focus', 'b1', 0, method='start', index=0, section='s1')
        s.ev('focus', 'b2', 20000, method='wheel', dir='forward', index=1, section='s1', **{'from': 'b1'})
        s.ev('section_jump', 'b3', 20000, to_section='s2', from_section='s1', dir='forward', distance=1, method='click')
        s.ev('focus', 'b3', 0, method='list', via='list', dir='forward', index=2, section='s2', **{'from': 'b2'})
        s.ev('section_jump', 'b1', 20000, to_section='s1', from_section='s2', dir='backward', distance=-1, method='click')
        s.ev('focus', 'b1', 0, method='list', via='list', dir='backward', index=0, section='s1', **{'from': 'b3'})
        s.ev('session_end', None, 20000, reason='close')
        r = analytics.analyse(s.events, PAPER)
        S = r['summary']
        self.assertEqual(S['layout'], 'one')
        self.assertIsNone(S['page_turns'])
        self.assertIsNone(S['n_pages'])
        self.assertEqual((S['section_jumps'], S['section_jumps_back'], S['section_jumps_ahead'], S['sections_jumped_to']), (2, 1, 1, 2))
        self.assertEqual(S['active_min'], round(80000 / 60000, 1))
        self.assertEqual(S['within_page_moves'], 1)          # the wheel move; the list jumps are not scrolling
        self.assertEqual([x['via'] for x in r['moves']], [None, None, 'list', 'list'])
        self.assertIn('[list]', S['traversal'])
        self.assertEqual(len(r['jumps']), 2)
