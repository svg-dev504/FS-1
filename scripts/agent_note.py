"""Reading-pattern note for one participant x paper, from a dashboard export.

    .venv\\Scripts\\python.exe scripts\\agent_note.py study_bundle.zip --participant P03 --paper my-paper [--out notes]
        [--settle-ms 1500] [--pause-s 60] [--crossref-window-s 300] [--dry-run]

Code computes the measures and episodes; the model (Gemini, GEMINI_API_KEY
from .env) only describes the pattern and drafts interview probes, and code
checks every id it cites (app/agent.py). This makes ONE or TWO model calls.
--dry-run writes the exact input the model would get and makes no call.
Import the resulting .json on the dashboard (Analysis view > Pattern agent).
The prompt is app/prompts/reading_pattern.txt.
"""

import argparse
import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import agent, analytics  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('bundle')
    ap.add_argument('--participant', required=True)
    ap.add_argument('--paper', required=True)
    ap.add_argument('--out', default='notes')
    ap.add_argument('--settle-ms', type=int, default=1500)
    ap.add_argument('--pause-s', type=int, default=60)
    ap.add_argument('--crossref-window-s', type=int, default=300)
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    z = zipfile.ZipFile(args.bundle)
    table = lambda name: json.loads(z.read(f'tables/{name}.json'))  # noqa: E731
    who = next((p for p in table('participants') if p['code'].upper() == args.participant.upper()), None)
    if not who:
        sys.exit(f'No participant {args.participant} in the export.')
    paper = json.loads(z.read(f'papers/{args.paper}/paper.json'))
    overrides = {r['section_id']: r['category'] for r in table('section_categories') if r['paper_id'] == args.paper}
    anns = [a for a in table('annotations') if a['participant_id'] == who['user_id'] and a['paper_id'] == args.paper and not a.get('deleted_at')]
    events = []
    for line in z.read('tables/events.jsonl').decode('utf-8').splitlines():
        e = json.loads(line)
        if e['participant_id'] == who['user_id'] and e['paper_id'] == args.paper and e.get('phase') == 'reading':
            events.append(e)
    params = {'settle_ms': args.settle_ms, 'pause_s': args.pause_s, 'crossref_window_s': args.crossref_window_s}
    result = analytics.analyse(events, paper, params, overrides, anns)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stem = f"{who['code']}__{args.paper}"
    if args.dry_run:
        payload = agent.build_input(result, paper, anns, overrides)
        (out / f'{stem}.input.json').write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding='utf-8')
        print(f'dry run: model input written to {out / (stem + ".input.json")} ({len(events)} events, no call made)')
        return
    note = agent.characterise(result, paper, anns, overrides)
    note.update(participant_code=who['code'], paper_id=args.paper, params=params)
    path = out / f'{stem}.json'
    path.write_text(json.dumps(note, ensure_ascii=False, indent=1), encoding='utf-8')
    print(f"{note['status']} ({note['model']}) -> {path}")
    for p in note['problems']:
        print('CHECK:', p)


if __name__ == '__main__':
    main()
