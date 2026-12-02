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
    'sections': [{'id': f's{k}', 'title': f'{k} Part', 'level': 1, 'parent': None,
                  'category': ['introduction', 'method', 'results', 'conclusion'][k % 4], 'first_block': None}
                 for k in range(4)],
    'blocks': [],
}
for i in range(24):
    btype = 'figure' if i % 6 == 4 else 'table' if i % 6 == 5 and i > 10 else 'paragraph'
    RANDOM_PAPER['blocks'].append({'id': f'b{i:02d}', 'type': btype, 'section': f's{i // 6}', 'label': f'Figure {i}' if btype != 'paragraph' else None,
                                   'words': 40 + (i * 7) % 90, 'refs': []})
for i, b in enumerate(RANDOM_PAPER['blocks']):
    if b['type'] == 'paragraph' and i % 3 == 0:
        target = RANDOM_PAPER['blocks'][min(23, (i // 6) * 6 + 4)]
        b['refs'] = [{'target': target['id'], 'kind': 'figure'}]


def random_stream(seed):
    rng = random.Random(seed)
    t, seq, events = 1_700_000_000_000.0 + seed * 1e7, 0, []
    n = len(RANDOM_PAPER['blocks'])

    def ev(typ, block=None, session='s1', **data):
        nonlocal seq
        seq += 1
        events.append({'session_id': session, 'seq': seq, 't_client': t, 'type': typ, 'block_id': block, 'data': data})
    session = 's1'
    cur = 0
    ev('session_start', session=session)
    ev('focus', RANDOM_PAPER['blocks'][0]['id'], session, method='start', dir='none', distance=0)
    for _ in range(rng.randint(20, 120)):
        t += rng.choice([200, 800, 1500, 3000, 9000, 20000, 45000, 90000])
        r = rng.random()
        if r < 0.55:
            to = max(0, min(n - 1, cur + rng.choice([1, 1, 1, 2, -1, -3, 5, -6])))
            d = to - cur
            ev('focus', RANDOM_PAPER['blocks'][to]['id'], session, method=rng.choice(['wheel', 'key', 'click', 'ref', 'back', 'search', 'outline']),
               dir='forward' if d > 0 else 'backward' if d < 0 else 'none', distance=d)
            cur = to
        elif r < 0.62:
            ev('zoom', RANDOM_PAPER['blocks'][cur]['id'], session, target=rng.choice(['figure', 'text']),
               **{'from': rng.choice([1, 1.5]), 'to': rng.choice([0.8, 2, 3])})
        elif r < 0.67:
            ev('figure_open', RANDOM_PAPER['blocks'][cur]['id'], session)
            t += rng.choice([1000, 5000])
            ev('figure_close', RANDOM_PAPER['blocks'][cur]['id'], session)
        elif r < 0.72:
            ev('visibility', None, session, state='hidden')
            t += rng.choice([5000, 70000, 200000])
            ev('visibility', None, session, state='visible')
        elif r < 0.76:
            ev('idle_start', None, session)
            t += rng.choice([30000, 100000])
            ev('idle_end', None, session)
        elif r < 0.85:
            ev('scroll', RANDOM_PAPER['blocks'][cur]['id'], session, dy=rng.randint(-300, 300), inner=rng.randint(0, 200), n=2)
        elif r < 0.9:
            ev(rng.choice(['heartbeat', 'search_query', 'ref_click', 'selection', 'window']), RANDOM_PAPER['blocks'][cur]['id'],
               session, kind='figure')
        elif r < 0.93:
            ev('session_end', None, session, reason='x')
            session = f's{seq}'
            t += 3_600_000
            ev('session_start', session=session)
            ev('focus', RANDOM_PAPER['blocks'][cur]['id'], session, method='restore', dir='none', distance=0)
    return events


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--real', nargs=2, metavar=('EVENTS', 'PAPER'))
    args = ap.parse_args()
    cases = [{'name': 'hand-built', 'paper': PAPER, 'events': cross_reading(), 'params': None}]
    for seed in range(200):
        params = None if seed % 2 else {'settle_ms': [0, 800, 3000][seed % 3], 'pause_s': [30, 60, 120][seed % 3]}
        cases.append({'name': f'random-{seed}', 'paper': RANDOM_PAPER, 'events': random_stream(seed), 'params': params})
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
