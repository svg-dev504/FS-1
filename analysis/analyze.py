"""Offline analysis of an exported study bundle (dashboard > Export > Everything).

    python analysis/analyze.py study_bundle.zip --out results/ [--settle-ms 1500] [--pause-s 60] [--crossref-window-s 300]

Recomputes every measure from the raw events with the parameters you give
(so thresholds can be varied for a sensitivity check), and writes CSV tables:

  metrics.csv                one row per participant x paper, all measures
  by_condition.csv           mean / median / min / max of each measure per condition (A, B)
  dwell_by_category.csv      active seconds per participant x paper x section role
  section_transitions.csv    settled moves between section roles (from -> to counts), per condition
  figure_visits.csv          one row per participant x paper x figure/table
  episodes.csv               every episode (cross-reference, look-back, re-reading, pause)
  annotations_by_label.csv   annotation counts per label x section role x block type
  annotations.csv            every annotation with its label and location

Standard library only; it imports the app's own analytics so numbers match
the dashboard exactly.
"""

import argparse
import csv
import json
import statistics
import sys
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import analytics  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('bundle')
    ap.add_argument('--out', default='results')
    ap.add_argument('--settle-ms', type=int, default=1500)
    ap.add_argument('--pause-s', type=int, default=60)
    ap.add_argument('--crossref-window-s', type=int, default=300)
    ap.add_argument('--phase', default='reading', help="events of this phase only ('all' for every phase)")
    args = ap.parse_args()
    params = {'settle_ms': args.settle_ms, 'pause_s': args.pause_s, 'crossref_window_s': args.crossref_window_s}

    z = zipfile.ZipFile(args.bundle)
    table = lambda name: json.loads(z.read(f'tables/{name}.json'))  # noqa: E731
    participants = {p['user_id']: p for p in table('participants')}
    assignments = table('assignments')
    labels = {l['id']: l for l in table('labels')}
    overrides = defaultdict(dict)
    for r in table('section_categories'):
        overrides[r['paper_id']][r['section_id']] = r['category']
    annotations = [a for a in table('annotations') if not a.get('deleted_at')]
    papers = {}
    for n in z.namelist():
        if n.startswith('papers/') and n.endswith('paper.json'):
            p = json.loads(z.read(n))
            papers[p['id']] = p
    events = defaultdict(list)
    for line in z.read('tables/events.jsonl').decode('utf-8').splitlines():
        e = json.loads(line)
        if args.phase != 'all' and e.get('phase') != args.phase:
            continue
        e['data'] = json.loads(e['data']) if isinstance(e['data'], str) else e['data']
        events[(e['participant_id'], e['paper_id'])].append(e)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    metrics, dwell_rows, fig_rows, ep_rows = [], [], [], []
    trans = defaultdict(Counter)
    for a in assignments:
        pid, paper_id = a['participant_id'], a['paper_id']
        if paper_id not in papers or pid not in participants:
            continue
        paper = papers[paper_id]
        anns = [x for x in annotations if x['participant_id'] == pid and x['paper_id'] == paper_id]
        r = analytics.analyse(events[(pid, paper_id)], paper, params, overrides[paper_id], anns)
        who = participants[pid]
        base = {'code': who['code'], 'role': who['role'], 'reading_freq': who['reading_freq'],
                'order_group': who['order_group'], 'paper_id': paper_id, 'condition': a['condition'],
                'position': a['position'], 'familiarity_paper': a['familiarity_paper'],
                'familiarity_topic': a['familiarity_topic']}
        metrics.append({**base, **r['summary']})
        for cat, ms in r['dwell']['category'].items():
            dwell_rows.append({**base, 'category': cat, 'active_s': round(ms / 1000, 1)})
        for f in r['figures']:
            fig_rows.append({**base, **{k: v for k, v in f.items() if k != 'cited_by'}, 'n_citing': len(f['cited_by'])})
        for e in r['episodes']:
            ep_rows.append({**base, **{k: (json.dumps(v) if isinstance(v, (list, dict)) else v) for k, v in e.items()}})
        sec_cat = {s['id']: overrides[paper_id].get(s['id'], s['category']) for s in paper['sections']}
        blk = {b['id']: b for b in paper['blocks']}
        seq = [sec_cat.get(blk[v['block']]['section'], 'other') for v in r['settled']]
        for x, y in zip(seq, seq[1:]):
            if x != y:
                trans[a['condition']][(x, y)] += 1

    write(out / 'metrics.csv', metrics)
    numeric = [k for k in (metrics[0] if metrics else {}) if isinstance(metrics[0][k], (int, float)) and k not in ('position',)]
    by_cond = []
    for cond in sorted({m['condition'] for m in metrics}):
        rows = [m for m in metrics if m['condition'] == cond]
        for k in numeric:
            vals = [m[k] for m in rows if isinstance(m[k], (int, float))]
            if vals:
                by_cond.append({'condition': cond, 'measure': k, 'n': len(vals), 'mean': round(statistics.mean(vals), 3),
                                'median': round(statistics.median(vals), 3), 'min': min(vals), 'max': max(vals)})
    write(out / 'by_condition.csv', by_cond)
    write(out / 'dwell_by_category.csv', dwell_rows)
    write(out / 'figure_visits.csv', fig_rows)
    write(out / 'episodes.csv', ep_rows)
    write(out / 'section_transitions.csv', [{'condition': c, 'from': f, 'to': t, 'count': n}
                                             for c, cnt in trans.items() for (f, t), n in cnt.most_common()])
    ann_rows, counts = [], Counter()
    for x in annotations:
        paper = papers.get(x['paper_id'])
        b = next((b for b in paper['blocks'] if b['id'] == x['block_id']), {}) if paper else {}
        sec = next((s for s in paper['sections'] if s['id'] == b.get('section')), {}) if paper else {}
        cat = overrides[x['paper_id']].get(sec.get('id'), sec.get('category'))
        label = labels.get(x['label_id'], {}).get('name') or 'own words'
        counts[(label, cat, b.get('type'))] += 1
        ann_rows.append({'code': participants.get(x['participant_id'], {}).get('code'), 'paper_id': x['paper_id'],
                         'label': label, 'own_words': x['custom_label'], 'note': x['note'], 'kind': x['kind'],
                         'block_id': x['block_id'], 'block_type': b.get('type'), 'block_label': b.get('label'),
                         'section': sec.get('title'), 'section_role': cat, 'quote': x['quote'], 'region': x['region'],
                         'researcher_codes': x['researcher_codes'], 'researcher_note': x['researcher_note']})
    write(out / 'annotations.csv', ann_rows)
    write(out / 'annotations_by_label.csv', [{'label': l, 'section_role': c, 'block_type': t, 'count': n}
                                              for (l, c, t), n in counts.most_common()])
    print(f'{len(metrics)} participant x paper rows, {sum(len(v) for v in events.values())} events, '
          f'{len(annotations)} annotations -> {out.resolve()}')


def write(path, rows):
    with open(path, 'w', newline='', encoding='utf-8') as f:
        if not rows:
            f.write('')
            return
        cols = list(dict.fromkeys(k for r in rows for k in r))
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)


if __name__ == '__main__':
    main()
