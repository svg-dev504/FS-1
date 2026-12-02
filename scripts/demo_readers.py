"""Live demonstration: run several scripted TEST readers at once, so the
dashboard's Live tab, alarms and analysis can be shown without real people.
Each reader signs in, reads every paper assigned to it (in its order) and signs
out, exactly like scripts/simulate_reader.py. Their events are stored like any
participant's, so use test participants only and remove them afterwards.

    .venv\\Scripts\\python.exe scripts\\demo_readers.py [--accounts notes/demo_accounts.json]
        [--speed 4] [--minutes 30] [--stagger 15]

The accounts file maps login IDs to passwords:
    {"P03": {"name": "...", "password": "..."}, "P04": {...}}
Stop early with Ctrl+C (the readers then show as "silent" on the dashboard).
"""

import argparse
import json
import random
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--accounts', default=str(ROOT / 'notes' / 'demo_accounts.json'))
    ap.add_argument('--speed', type=float, default=4.0, help='simulated seconds per real second (1 = real time)')
    ap.add_argument('--minutes', type=float, default=30.0, help='simulated reading time per paper')
    ap.add_argument('--stagger', type=float, default=15.0, help='real seconds between readers starting')
    args = ap.parse_args()
    path = Path(args.accounts)
    if not path.exists():
        raise SystemExit(f'No accounts file at {path}')
    accounts = json.loads(path.read_text(encoding='utf-8'))
    per_paper = args.minutes * 60 / args.speed
    print(f'Starting {len(accounts)} scripted readers: {", ".join(accounts)}')
    print(f'About {per_paper / 60:.0f} real minutes per paper. Watch the Live tab of the dashboard (admin.html).')
    print('Press Ctrl+C to stop.\n')
    procs, threads = [], []
    try:
        for i, (code, acc) in enumerate(accounts.items()):
            if i:
                time.sleep(args.stagger)
            p = subprocess.Popen(
                [sys.executable, '-u', str(ROOT / 'scripts' / 'simulate_reader.py'), '--user', code, '--password', acc['password'],
                 '--speed', str(args.speed), '--minutes', str(args.minutes), '--seed', str(random.randrange(1 << 30))],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=str(ROOT))
            procs.append(p)
            print(f'{code} started')
            t = threading.Thread(target=relay, args=(code, p), daemon=True)
            t.start()
            threads.append(t)
        for p in procs:
            p.wait()
        for t in threads:
            t.join()
        print('\nAll readers have finished and signed out.')
    except KeyboardInterrupt:
        for p in procs:
            p.terminate()
        print('\nStopped.')


def relay(code, proc):
    for line in proc.stdout:
        line = line.rstrip()
        if line:
            print(line if line.startswith(code) else f'{code}: {line}')


if __name__ == '__main__':
    main()
