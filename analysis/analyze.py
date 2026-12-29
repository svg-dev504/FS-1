"""Offline analysis of an exported study bundle (dashboard > Export > Everything).

    python analysis/analyze.py study_bundle.zip --out results/ [--settle-ms 1500] [--pause-s 120]

Recomputes every measure from the raw events with the parameters you give
(so thresholds can be varied for a sensitivity check), and writes CSV tables:

  metrics.csv                one row per participant x paper, all measures
  by_condition.csv           mean / median / min / max of each measure per condition (A, B)
  sittings.csv               one row per participant x paper x sitting (date, pages, turns, break before)
  page_dwell.csv             active seconds per participant x paper x page
  page_sequence.csv          every settled page visit in order (participant x paper x step)
  section_dwell.csv          active seconds, passages read and read again per participant x paper x section
  passages.csv               every passage read: section, page, active seconds, times read, read again
  passage_sequence.csv       every settled passage visit in order (participant x paper x step)
  traversal.csv              every move, like a game record: unit (§3.2 ¶4, Figure 2, Figure 2 caption),
                             page, sitting and kind of move (next, skip ahead, back, to a figure, figure <-> caption)
  figure_visits.csv          one row per participant x paper x figure/table
  episodes.csv               every episode (cross-reference, look-back, re-reading, break, pause)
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
    ap.add_argument('--pause-s', type=int, default=120)
    ap.add_argument('--phase', default='reading', help="events of this phase only ('all' for every phase)")
    args = ap.parse_args()
    params = {'settle_ms': args.settle_ms, 'pause_s': args.pause_s}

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
    metrics, dwell_rows, fig_rows, ep_rows, sit_rows, seq_rows = [], [], [], [], [], []
    sec_rows, passage_rows, pseq_rows, move_rows = [], [], [], []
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
                'familiarity_topic': a['familiarity_topic'],
                # the four reading ease statements, 1-7 (blank in exports made before they were asked)
                **{k: a.get(k) for k in ('ease_figure_there', 'ease_part_clear', 'ease_kept_place', 'ease_effort')}}
        metrics.append({**base, **r['summary']})
        for page, ms in sorted(r['dwell']['page'].items()):
            dwell_rows.append({**base, 'page': page, 'active_s': round(ms / 1000, 1)})
        for f in r['figures']:
            fig_rows.append({**base, **{k: (json.dumps(v) if isinstance(v, list) else v) for k, v in f.items()}})
        for e in r['episodes']:
            ep_rows.append({**base, **{k: (json.dumps(v) if isinstance(v, (list, dict)) else v) for k, v in e.items()}})
        for x in r['sittings']:
            sit_rows.append({**base, **x})
        for k, v in enumerate(r['settled']):
            seq_rows.append({**base, 'step': k + 1, 'page': v['page'], 'start': v['start'], 'active_s': round(v['active_ms'] / 1000, 1),
                             'how': v['method']})
        for x in r['sections']:
            sec_rows.append({**base, **x, 'active_s': round(x['active_ms'] / 1000, 1)})
        for x in r['passages']:
            passage_rows.append({**base, **x, 'active_s': round(x['active_ms'] / 1000, 1)})
        for x in r['moves']:
            move_rows.append({**base, **x, 'active_s': round(x['active_ms'] / 1000, 1)})
        for k, v in enumerate(r['passage_visits']):
            pseq_rows.append({**base, 'step': k + 1, 'block': v['block'], 'start': v['start'],
                              'active_s': round(v['active_ms'] / 1000, 1), 'how': v['method']})

    write(out / 'metrics.csv', metrics)
    # a measure is numeric if any reading has a number for it (an answer can be missing in the first)
    numeric = [k for k in (metrics[0] if metrics else {}) if any(isinstance(m.get(k), (int, float)) for m in metrics) and k not in ('position',)]
    by_cond = []
    for cond in sorted({m['condition'] for m in metrics}):
        rows = [m for m in metrics if m['condition'] == cond]
        for k in numeric:
            vals = [m[k] for m in rows if isinstance(m[k], (int, float))]
            if vals:
                by_cond.append({'condition': cond, 'measure': k, 'n': len(vals), 'mean': round(statistics.mean(vals), 3),
                                'median': round(statistics.median(vals), 3), 'min': min(vals), 'max': max(vals)})
    write(out / 'by_condition.csv', by_cond)
    write(out / 'sittings.csv', sit_rows)
    write(out / 'page_dwell.csv', dwell_rows)
    write(out / 'page_sequence.csv', seq_rows)
    write(out / 'section_dwell.csv', sec_rows)
    write(out / 'passages.csv', passage_rows)
    write(out / 'passage_sequence.csv', pseq_rows)
    write(out / 'traversal.csv', move_rows)
    write(out / 'figure_visits.csv', fig_rows)
    write(out / 'episodes.csv', ep_rows)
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
    with open(path, 'w', newline='', encoding='utf-8-sig') as f:   # Excel reads UTF-8 with the mark
        if not rows:
            f.write('')
            return
        cols = list(dict.fromkeys(k for r in rows for k in r))
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)


if __name__ == '__main__':
    main()
