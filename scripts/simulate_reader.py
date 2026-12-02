"""Pilot tool: a scripted reader that signs in as a TEST participant and writes
plausible reading events to Supabase, so the live dashboard, alarms and
analysis can be checked without a person. Its events are stored like any
other participant's, so use a test participant (delete it afterwards on the
dashboard).

    .venv\\Scripts\\python.exe scripts\\simulate_reader.py --user P99 --password <its password>
        [--paper <paper id>[,<paper id>...] | assigned] [--speed 20] [--minutes 12] [--seed 1]

(The Supabase address and key default to the ones in web/config.js. To run several
test participants at once for a live demonstration, see scripts/demo_readers.py.)

The reading model: mostly forward, one block at a time, dwell proportional to
word count; when a paragraph cites a figure, sometimes jump to it, inspect and
zoom it and come back, sometimes more than once; an occasional look back; one
idle spell and one hidden-tab spell.
"""

import argparse
import random
import re
import time
from pathlib import Path

import requests


class Supa:
    def __init__(self, url, key):
        self.url, self.key, self.token = url.rstrip('/'), key, None

    def headers(self, **extra):
        h = {'apikey': self.key, 'Content-Type': 'application/json', **extra}
        h['Authorization'] = f'Bearer {self.token or self.key}'
        return h

    def rpc(self, name, args):
        r = requests.post(f'{self.url}/rest/v1/rpc/{name}', json=args, headers=self.headers(), timeout=30)
        r.raise_for_status()
        return r.json() if r.content else None  # functions returning void send no body

    def sign_in(self, login_id, password):
        email = self.rpc('login_email', {'login_id': login_id})
        if not email:
            raise SystemExit(f'No participant {login_id}')
        r = requests.post(f'{self.url}/auth/v1/token?grant_type=password', json={'email': email, 'password': password},
                          headers=self.headers(), timeout=30)
        if r.status_code != 200:
            raise SystemExit('Sign-in failed: wrong login ID or password')
        self.token = r.json()['access_token']

    def events(self, rows):
        r = requests.post(f'{self.url}/rest/v1/events?on_conflict=session_id,seq', json=rows, timeout=30,
                          headers=self.headers(Prefer='resolution=ignore-duplicates,return=minimal'))
        if r.status_code >= 300:
            raise SystemExit(f'Saving events failed: {r.status_code} {r.text[:200]}')

    def visit(self, kind):
        """Record a sign-in / paper-list / sign-out visit, as the website does."""
        r = requests.post(f'{self.url}/rest/v1/visits', json={'kind': kind, 'client': 'simulated reader'}, timeout=30,
                          headers=self.headers(Prefer='return=minimal'))
        if r.status_code >= 300:
            raise SystemExit(f'Saving a visit failed: {r.status_code} {r.text[:200]}')

    def download_paper(self, paper_id):
        r = requests.get(f'{self.url}/storage/v1/object/authenticated/papers/{paper_id}/paper.json', headers=self.headers(), timeout=60)
        if r.status_code != 200:
            raise SystemExit(f'Cannot read paper {paper_id} as this participant (is it assigned?)')
        return r.json()


def site_config():
    """The Supabase address and public key the website itself uses."""
    text = (Path(__file__).resolve().parents[1] / 'web' / 'config.js').read_text(encoding='utf-8')
    return {k: re.search(rf"{k}: '([^']*)'", text).group(1) for k in ('supabaseUrl', 'supabaseAnonKey')}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--url', default=None, help='default: supabaseUrl in web/config.js')
    ap.add_argument('--anon-key', default=None, help='default: supabaseAnonKey in web/config.js')
    ap.add_argument('--user', required=True)
    ap.add_argument('--password', required=True)
    ap.add_argument('--paper', default='assigned',
                    help='paper id, several separated by commas (read in that order), or "assigned": '
                         'every paper assigned to the participant, in their order (default)')
    ap.add_argument('--speed', type=float, default=20.0, help='simulated seconds per real second')
    ap.add_argument('--minutes', type=float, default=12.0, help='simulated reading time')
    ap.add_argument('--seed', type=int, default=1)
    args = ap.parse_args()
    rng = random.Random(args.seed)
    if not (args.url and args.anon_key):
        cfg = site_config()
        args.url, args.anon_key = args.url or cfg['supabaseUrl'], args.anon_key or cfg['supabaseAnonKey']
    db = Supa(args.url, args.anon_key)
    db.sign_in(args.user, args.password)
    db.visit('sign_in')
    if args.paper == 'assigned':
        order = [p['paper_id'] for p in sorted(db.rpc('my_papers', {}), key=lambda p: p['ord'])]
    else:
        order = [p.strip() for p in args.paper.split(',') if p.strip()]
    for paper_id in order:
        db.visit('open_home')
        time.sleep(rng.uniform(3, 8) / args.speed)
        read_paper(db, args, rng, paper_id)
    db.visit('sign_out')


def read_paper(db, args, rng, paper_id):
    papers = {p['paper_id']: p for p in db.rpc('my_papers', {})}
    if paper_id not in papers:
        raise SystemExit(f'{paper_id} is not assigned to {args.user}')
    if papers[paper_id]['familiarity_paper'] is None:
        db.rpc('set_familiarity', {'pid': paper_id, 'paper_level': rng.randint(1, 3), 'topic_level': rng.randint(2, 5)})
    blocks = db.download_paper(paper_id)['blocks']
    sid = db.rpc('start_session', {'pid': paper_id, 'client': {'simulated': True}})['session_id']
    seq, clock, budget = 0, time.time() * 1000, args.minutes * 60000

    def emit(typ, block=None, data=None, wait_ms=0):
        nonlocal seq, clock
        if wait_ms:
            time.sleep(wait_ms / 1000 / args.speed)
            clock += wait_ms
        seq += 1
        db.events([{'session_id': sid, 'seq': seq, 't_client': clock, 'type': typ, 'block_id': block, 'data': data or {}}])

    def dwell(b):
        if b['type'] in ('figure', 'table', 'algorithm'):
            return rng.uniform(6000, 25000)
        return max(1500, (b.get('words') or 40) / rng.uniform(180, 260) * 60000)

    state = {'i': 0, 'cur': blocks[0]['id']}

    def move(to, method):
        d = to - state['i']
        emit('focus', blocks[to]['id'], {'from': state['cur'], 'method': method, 'distance': d, 'index': to,
                                         'dir': 'forward' if d > 0 else 'backward' if d < 0 else 'none', 'type': blocks[to]['type']})
        state['i'], state['cur'] = to, blocks[to]['id']

    emit('session_start', None, {'phase': 'reading', 'simulated': True})
    emit('focus', state['cur'], {'from': None, 'method': 'start', 'distance': 0, 'dir': 'none', 'index': 0})
    started = clock
    idle_done = hidden_done = False
    while state['i'] < len(blocks) - 1 and clock - started < budget:
        i = state['i']
        b = blocks[i]
        emit('heartbeat', state['cur'], {'idle': False}, wait_ms=dwell(b) * 0.5)
        refs = [r for r in b.get('refs', []) if r['kind'] in ('figure', 'table')]
        if refs and rng.random() < 0.7:
            target = next(k for k, x in enumerate(blocks) if x['id'] == refs[0]['target'])
            for _ in range(rng.choice([1, 1, 2, 3])):
                emit('ref_click', state['cur'], {'kind': refs[0]['kind'], 'target': refs[0]['target'], 'text': 'ref'}, wait_ms=800)
                move(target, 'ref')
                if rng.random() < 0.5:
                    emit('figure_open', state['cur'], {'via': 'click'}, wait_ms=1200)
                    emit('zoom', state['cur'], {'target': 'figure', 'from': 1, 'to': round(rng.uniform(1.5, 3), 2), 'method': 'wheel'}, wait_ms=2500)
                    emit('figure_close', state['cur'], {'via': 'escape', 'ms': 9000}, wait_ms=6500)
                else:
                    emit('heartbeat', state['cur'], {}, wait_ms=dwell(blocks[target]))
                move(i, 'back' if rng.random() < 0.5 else 'click')
                emit('heartbeat', state['cur'], {}, wait_ms=dwell(b) * 0.3)
        if not idle_done and clock - started > budget * 0.4:
            emit('idle_start', state['cur'], {'after_ms': 60000}, wait_ms=60000)
            emit('idle_end', state['cur'], {'idle_ms': 95000}, wait_ms=35000)
            idle_done = True
        if not hidden_done and clock - started > budget * 0.6:
            emit('visibility', state['cur'], {'state': 'hidden'}, wait_ms=2000)
            emit('visibility', state['cur'], {'state': 'visible'}, wait_ms=70000)
            hidden_done = True
        if i > 6 and rng.random() < 0.08:
            move(max(0, i - rng.randint(3, 6)), 'wheel')
            emit('heartbeat', state['cur'], {}, wait_ms=4000)
            move(min(len(blocks) - 1, i + 1), 'click')
        emit('scroll', state['cur'], {'dy': 120, 'inner': 0, 'n': 1}, wait_ms=dwell(b) * 0.5)
        move(state['i'] + 1, rng.choice(['wheel', 'wheel', 'key']))
    finished = state['i'] >= len(blocks) - 1
    if finished:
        emit('paper_finish', state['cur'], {'phase': 'reading', 'at_index': state['i']}, wait_ms=3000)
        db.rpc('finish_paper', {'pid': paper_id})
    emit('session_end', state['cur'], {'reason': 'simulated'}, wait_ms=1000)
    print(f'{args.user} {paper_id}: sent {seq} events over {round((clock - started) / 60000, 1)} simulated minutes'
          + (' (finished)' if finished else ''))


if __name__ == '__main__':
    main()
