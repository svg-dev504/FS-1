"""Write event streams and the Python analysis of each, for tests/js/parity.mjs.

    .venv\\Scripts\\python.exe tests\\js\\make_fixtures.py [--real events.json paper.json]

Streams: the hand-built stream from tests/test_analytics.py, 200 seeded random
streams that use every event type, sessions, hidden/idle spells and figure
viewing, and optionally real recorded events.
"""

import argparse
import json
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from app import analytics  # noqa: E402
from tests.test_analytics import PAPER, cross_reading  # noqa: E402

RANDOM_PAPER = {
    'id': 'rand', 'title': 'Random',
    # Section names cover a numbered section, an unnumbered subsection, a
    # title that starts with a capital letter but is no appendix, and an appendix.
    'sections': [{'id': f's{k}', 'title': ['1 Part', 'Unnumbered part', 'A Study of parts', 'B Extra'][k], 'level': 1 + (k == 1),
                  'parent': 's0' if k == 1 else None,
                  'category': ['introduction', 'method', 'results', 'appendix'][k], 'first_block': None}
                 for k in range(4)],
    'blocks': [],
}
for i in range(24):
    # Figures 4 and 10 have their caption as a unit of its own just after them.
    btype = 'figure' if i % 6 == 4 else ('caption' if i < 12 else 'table') if i % 6 == 5 else 'paragraph'
    label = None if btype == 'paragraph' else f'Figure {i - 1} caption' if btype == 'caption' else f'Figure {i}'
    RANDOM_PAPER['blocks'].append({'id': f'b{i:02d}', 'type': btype, 'section': f's{i // 6}' if i < 23 else None, 'label': label,
                                   'words': 40 + (i * 7) % 90, 'refs': [], **({'of': f'b{i - 1:02d}'} if btype == 'caption' else {})})
for i, b in enumerate(RANDOM_PAPER['blocks']):
    if b['type'] == 'paragraph' and i % 3 == 0:
        target = RANDOM_PAPER['blocks'][min(23, (i // 6) * 6 + 4)]
        b['refs'] = [{'target': target['id'], 'kind': 'figure'}]


# Pages of the random paper: 8 pages of 3 blocks each (the figure of each
# section sits on the second page of that section).
RANDOM_PAGES = {k + 1: [3 * k, 3 * k + 2] for k in range(8)}


def random_stream(seed):
    rng = random.Random(seed)
    t, seq, events = 1_700_000_000_000.0 + seed * 1e7, 0, []
    n = len(RANDOM_PAGES)

    def ev(typ, block=None, session='s1', **data):
        nonlocal seq
        seq += 1
        events.append({'session_id': session, 'seq': seq, 't_client': t, 'type': typ, 'block_id': block, 'data': data})

    focus = None

    def set_focus(i, method, session, via=None):
        nonlocal focus
        frm = focus
        if i == frm and method not in ('start', 'restore'):
            return
        b = RANDOM_PAPER['blocks'][i]
        d = 0 if frm is None else i - frm
        ev('focus', b['id'], session, method=method, via=via, distance=d, dir='forward' if d > 0 else 'backward' if d < 0 else 'none',
           index=i, section=b['section'], **{'from': None if frm is None else RANDOM_PAPER['blocks'][frm]['id']})
        focus = i

    def page(to, frm, method, session):
        d = 0 if frm is None else to - frm
        rg = RANDOM_PAGES[to] if rng.random() > 0.05 else None
        ev('page', RANDOM_PAPER['blocks'][RANDOM_PAGES[to][0]]['id'], session, page=to, method=method, distance=d,
           dir='forward' if d > 0 else 'backward' if d < 0 else 'none', n_pages=n, range=rg,
           **{'from': frm})
        if rng.random() < 0.9:     # the focus follows the page (first passage forwards, last backwards)
            i0, i1 = RANDOM_PAGES[to]
            set_focus(focus if focus is not None and i0 <= focus <= i1 and method != 'restore' else i1 if d < 0 else i0, method, session, 'page')
    session = 's1'
    cur = 1
    ev('session_start', session=session, tz=rng.choice([0, 330, -300]), n_pages=n)
    page(1, None, 'start', session)
    for _ in range(rng.randint(20, 120)):
        t += rng.choice([200, 800, 1500, 3000, 9000, 20000, 45000, 90000, 150000])
        r = rng.random()
        here = RANDOM_PAPER['blocks'][RANDOM_PAGES[cur][0]]['id']
        if r < 0.55:
            to = max(1, min(n, cur + rng.choice([1, 1, 1, 2, -1, -1, -3, 4, 0])))
            page(to, cur, rng.choice(['key', 'button', 'wheel', 'swipe', 'search', 'marks', 'layout']), session)
            cur = to
        elif r < 0.60 and focus is not None:     # the focus moves within the page
            i0, i1 = RANDOM_PAGES[cur]
            set_focus(rng.randint(i0, i1), rng.choice(['wheel', 'key', 'click', 'swipe', 'search']), session)
        elif r < 0.62:
            ev('zoom', here, session, target=rng.choice(['figure', 'page']),
               **{'from': rng.choice([1, 1.5]), 'to': rng.choice([0.8, 2, 3])})
        elif r < 0.67:
            fig = RANDOM_PAPER['blocks'][RANDOM_PAGES[cur][1]]['id']
            ev('figure_open', fig, session)
            t += rng.choice([1000, 5000])
            ev('figure_close', fig, session)
        elif r < 0.72:
            ev('visibility', None, session, state='hidden')
            t += rng.choice([5000, 70000, 200000])
            ev('visibility', None, session, state='visible')
        elif r < 0.76:
            ev('idle_start', None, session)
            t += rng.choice([30000, 100000])
            ev('idle_end', None, session)
        elif r < 0.85:
            ev('scroll', here, session, dy=rng.randint(-300, 300), **({'dist': rng.randint(0, 600)} if rng.random() < 0.7 else {}),
               **({'wheel_dy': rng.randint(-500, 500), 'wheel_n': 3} if rng.random() < 0.6 else {}), n=2)
        elif r < 0.9:
            ev(rng.choice(['heartbeat', 'search_query', 'ref_click', 'selection', 'window', 'paper_finish']), here, session, kind='figure')
        elif r < 0.93:
            ev('session_end', None, session, reason='close')
            session = f's{seq}'
            t += rng.choice([600_000, 3_600_000, 30 * 3_600_000])
            ev('session_start', session=session, tz=0)
            page(cur, cur, 'restore', session)
    return events


def random_scroll_stream(seed, card=True):
    """The scrolling reader in one column: no pages; the focus follows the
    scrolling, and now and then a section is picked in the list of sections.
    What is on screen is logged when the screen stops ('view'). card=False: two
    columns, with no card: only the views say where they read."""
    rng = random.Random((10_000 if card else 20_000) + seed)
    t, seq, events = 1_700_000_000_000.0 + seed * 1e7, 0, []
    blocks = RANDOM_PAPER['blocks']
    order = [sec['id'] for sec in RANDOM_PAPER['sections']]
    first_of = {}
    for i, b in enumerate(blocks):
        first_of.setdefault(b['section'], i)

    def ev(typ, block=None, session='s1', **data):
        nonlocal seq
        seq += 1
        events.append({'session_id': session, 'seq': seq, 't_client': t, 'type': typ, 'block_id': block, 'data': data})

    focus = None

    def view(session):
        i0, i1 = max(0, focus - rng.randint(0, 2)), min(len(blocks) - 1, focus + rng.randint(0, 3))
        units = [[blocks[i]['id'], rng.choice([0.2, 0.5, 0.8, 1]), rng.choice([0.05, 0.2, 0.45])] for i in range(i0, i1 + 1)]
        if rng.random() < 0.05:
            units.append(['no-such-unit', 1, 1])
        y = None if rng.random() < 0.02 else round(focus / len(blocks), 4)
        ev('view', blocks[focus]['id'] if rng.random() < 0.95 else None, session, y=y, h=rng.choice([0.02, 0.05, 0.12]),
           units=units, page=None, focus=blocks[focus]['id'] if card else None)

    def set_focus(i, method, session, via=None):
        nonlocal focus
        frm = focus
        if i == frm and method not in ('start', 'restore'):
            return
        b = blocks[i]
        d = 0 if frm is None else i - frm
        if card:
            ev('focus', b['id'], session, method=method, via=via, distance=d, dir='forward' if d > 0 else 'backward' if d < 0 else 'none',
               index=i, section=b['section'], page=None, **{'from': None if frm is None else blocks[frm]['id']})
        focus = i
        if not card or rng.random() < 0.7:
            view(session)
    session = 's1'
    ev('session_start', session=session, tz=rng.choice([0, 330]), layout='one' if card else 'two', n_pages=None)
    set_focus(0, 'start', session)
    for _ in range(rng.randint(20, 120)):
        t += rng.choice([200, 800, 1500, 3000, 9000, 20000, 45000, 90000])
        r = rng.random()
        if r < 0.6:
            set_focus(max(0, min(len(blocks) - 1, focus + rng.choice([1, 1, 1, 2, -1, -2, 0, -6, 4]))), rng.choice(['wheel', 'key', 'touch', 'scroll']), session)
        elif r < 0.72:
            to = rng.choice(order)
            if to not in first_of:
                continue
            frm = blocks[focus]['section']
            d = order.index(to) - order.index(frm) if frm in order else None
            ev('section_jump', blocks[first_of[to]]['id'], session, to_section=to, from_section=frm, method='click', distance=d,
               dir=None if d is None else 'forward' if d > 0 else 'backward' if d < 0 else 'none')
            set_focus(first_of[to], 'list', session, 'list')
        elif r < 0.77:
            ev('visibility', None, session, state='hidden')
            t += rng.choice([5000, 70000, 200000])
            ev('visibility', None, session, state='visible')
        elif r < 0.82:
            # a figure or a table enlarged in the viewer, sometimes zoomed there
            kind = rng.choice(['figure', 'table'])
            fig = next(b['id'] for b in blocks if b['type'] == kind)
            ev('figure_open', fig, session, type=kind)
            t += rng.choice([1000, 5000])
            if rng.random() < 0.5:
                ev('zoom', fig, session, target=kind, **{'from': 1, 'to': rng.choice([1.25, 2, 0.8])}, method='wheel')
            ev('figure_close', fig, session)
        elif r < 0.9:
            ev('scroll', blocks[focus]['id'], session, dy=rng.randint(-300, 300), dist=rng.randint(0, 600), wheel_dy=rng.randint(-500, 500), wheel_n=3, n=2, page=None)
        elif r < 0.93:
            ev('reached_end', blocks[focus]['id'], session)
        elif r < 0.96:
            ev('session_end', None, session, reason='close')
            session = f's{seq}'
            t += rng.choice([600_000, 3_600_000])
            ev('session_start', session=session, tz=0, layout='one' if card else 'two')
            set_focus(focus, 'restore', session)
    return events


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--real', nargs=2, metavar=('EVENTS', 'PAPER'))
    args = ap.parse_args()
    cases = [{'name': 'hand-built', 'paper': PAPER, 'events': cross_reading(), 'params': None}]
    # The same, with the figure's caption still inside the figure: both copies split it off.
    with_caption = {**PAPER, 'blocks': [dict(b, caption='Figure 1: a toy figure.') if b['type'] == 'figure' else b for b in PAPER['blocks']]}
    cases.append({'name': 'caption-split', 'paper': with_caption, 'events': cross_reading(), 'params': None})
    for seed in range(200):
        params = None if seed % 2 else {'settle_ms': [0, 800, 3000][seed % 3], 'pause_s': [30, 60, 120][seed % 3], 'lookback_min_pages': [1, 2, 3][seed % 3]}
        cases.append({'name': f'random-{seed}', 'paper': RANDOM_PAPER, 'events': random_stream(seed), 'params': params})
    for seed in range(60):
        params = None if seed % 2 else {'settle_ms': [0, 800, 3000][seed % 3]}
        cases.append({'name': f'scroll-{seed}', 'paper': RANDOM_PAPER, 'events': random_scroll_stream(seed), 'params': params})
    for seed in range(60):
        params = None if seed % 2 else {'settle_ms': [0, 800, 3000][seed % 3]}
        cases.append({'name': f'two-columns-{seed}', 'paper': RANDOM_PAPER, 'events': random_scroll_stream(seed, card=False), 'params': params})
    if args.real:
        cases.append({'name': 'real-recording', 'paper': json.loads(Path(args.real[1]).read_text(encoding='utf-8')),
                      'events': json.loads(Path(args.real[0]).read_text(encoding='utf-8')), 'params': None})
    for c in cases:
        c['expected'] = analytics.analyse(c['events'], c['paper'], c['params'])
    out = Path(__file__).with_name('fixtures.json')
    out.write_text(json.dumps(cases), encoding='utf-8')
    print(f'{len(cases)} cases -> {out}')


if __name__ == '__main__':
    main()
