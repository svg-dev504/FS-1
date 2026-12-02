"""From raw reader events to the study's measures.

Everything here is plain code over the event log, so every number is
reproducible from the export. Definitions follow the study plan's three
measure groups (A navigation, B text-figure, C continuity) with the focused
reader's *block* (one paragraph / figure / table) in place of the PDF page.

Vocabulary
    visit           a stretch of time a block is in focus
    active time     time the page is visible and the reader has not gone idle
                    (the reader's own idle detector, no input for N seconds)
    settled visit   a visit with at least `settle_ms` of active time. Visits
                    shorter than that are the reader passing *through*
                    blurred blocks on the way somewhere, so transitions are
                    counted between settled visits.
    text block      paragraph, equation, references
    visual block    figure, table, algorithm
    pause           a gap of more than `pause_s` between interaction events
                    (heartbeats are not interaction). Inactivity is not loss of
                    attention: these measure *interaction continuity*.
"""

import bisect
import math
from collections import Counter, defaultdict

VISUAL = {'figure', 'table', 'algorithm'}
TEXT = {'paragraph', 'equation', 'references'}
NON_INTERACTION = {'heartbeat', 'session_end', 'visibility', 'idle_start', 'window'}
DEFAULTS = {'settle_ms': 1500, 'pause_s': 60, 'crossref_window_s': 300, 'lookback_min_blocks': 3}


def _params(params):
    p = dict(DEFAULTS)
    for k, v in (params or {}).items():
        if k in p and v is not None:
            p[k] = type(p[k])(v)
    return p


def paper_index(paper, category_overrides=None):
    blocks = paper['blocks']
    idx = {b['id']: i for i, b in enumerate(blocks)}
    sections = {s['id']: dict(s) for s in paper.get('sections', [])}
    for sid, cat in (category_overrides or {}).items():
        if sid in sections:
            sections[sid]['category'] = cat
    cites = defaultdict(set)      # visual block -> text blocks citing it
    for b in blocks:
        for r in b.get('refs', []):
            if r.get('kind') in ('figure', 'table', 'algorithm'):
                cites[r['target']].add(b['id'])
    return {'blocks': blocks, 'idx': idx, 'by_id': {b['id']: b for b in blocks},
            'sections': sections, 'cites': cites}


def _kind(block):
    if block is None:
        return None
    return 'visual' if block['type'] in VISUAL else 'text'


def build_visits(events, pi):
    """Walk the events in time order and cut them into focus visits with
    active (visible, not idle) time. Returns visits and the activity spans."""
    visits = []
    current = None          # open visit dict
    active = False
    last_t = None
    session = None
    viewer_open = None

    def close(t):
        nonlocal current
        if current is not None:
            if active and last_t is not None:
                current['active_ms'] += max(0.0, t - last_t)
            current['end'] = t
            visits.append(current)
            current = None

    def tick(t):
        nonlocal last_t
        if current is not None and active and last_t is not None:
            current['active_ms'] += max(0.0, t - last_t)
        last_t = t

    for e in events:
        t = e['t_client']
        typ = e['type']
        data = e.get('data') or {}
        if e['session_id'] != session:
            if current is not None:
                close(last_t if last_t is not None else t)
            session = e['session_id']
            active = True
            last_t = t
        tick(t)
        if typ == 'focus':
            to = e.get('block_id')
            if current is not None and current['block'] == to:
                continue
            close(t)
            if to in pi['idx']:
                current = {'block': to, 'start': t, 'end': t, 'active_ms': 0.0,
                           'method': data.get('method'), 'session': session,
                           'viewer_ms': 0.0, 'zooms': 0}
            last_t = t
        elif typ in ('idle_start',) or (typ == 'visibility' and data.get('state') == 'hidden'):
            active = False
        elif typ in ('idle_end',) or (typ == 'visibility' and data.get('state') == 'visible'):
            active = True
        elif typ == 'session_end':
            close(t)
            active = False
        elif typ == 'figure_open':
            viewer_open = t
        elif typ == 'figure_close' and viewer_open is not None:
            if current is not None:
                current['viewer_ms'] += max(0.0, t - viewer_open)
            viewer_open = None
        elif typ == 'zoom' and current is not None and data.get('target') == 'figure':
            current['zooms'] += 1
    if current is not None:
        close(last_t)
    for v in visits:
        b = pi['by_id'].get(v['block'])
        v['index'] = pi['idx'].get(v['block'])
        v['type'] = b['type'] if b else None
        v['kind'] = _kind(b)
        v['section'] = b['section'] if b else None
    return visits


def settle(visits, settle_ms):
    out = []
    for v in visits:
        if v['active_ms'] < settle_ms and v['viewer_ms'] <= 0 and v['zooms'] == 0:
            continue
        if out and out[-1]['block'] == v['block']:
            prev = out[-1]
            prev['active_ms'] += v['active_ms']
            prev['viewer_ms'] += v['viewer_ms']
            prev['end'] = v['end']
            continue
        out.append(dict(v))
    return out


def _transition_counts(seq, pi, prefix):
    m = Counter()
    for a, b in zip(seq, seq[1:]):
        d = b['index'] - a['index']
        m[f'{prefix}transitions'] += 1
        m[f'{prefix}forward'] += d > 0
        m[f'{prefix}backward'] += d < 0
        m[f'{prefix}jumps'] += abs(d) > 1
    return m


def _pauses(events, pause_ms):
    inter = [e for e in events if e['type'] not in NON_INTERACTION]
    pauses = []
    for a, b in zip(inter, inter[1:]):
        gap = b['t_client'] - a['t_client']
        if gap > pause_ms:
            pauses.append({'start': a['t_client'], 'end': b['t_client'], 'ms': gap,
                           'block': a.get('block_id'),
                           'between_sessions': a['session_id'] != b['session_id']})
    return pauses


def _resumptions(events):
    """Resume points (page visible again, a new session) and the time to the
    next interaction, plus whether the reader went back within 60 s."""
    back_times = [e['t_client'] for e in events if e['type'] == 'focus'
                  and (e.get('data') or {}).get('dir') == 'backward']
    out = []
    pending = None
    for e in events:
        typ, data = e['type'], e.get('data') or {}
        if typ == 'session_start' or (typ == 'visibility' and data.get('state') == 'visible'):
            pending = {'at': e['t_client'], 'why': 'session' if typ == 'session_start' else 'return',
                       'block': e.get('block_id')}
            continue
        automatic = typ == 'focus' and data.get('method') in ('start', 'restore')
        if pending and not automatic and typ not in NON_INTERACTION and                 typ not in ('session_start', 'figure_close', 'familiarity', 'resize', 'window'):
            i = bisect.bisect_left(back_times, pending['at'])
            back = i < len(back_times) and back_times[i] <= pending['at'] + 60000
            out.append({**pending, 'latency_ms': e['t_client'] - pending['at'], 'went_back_60s': back})
            pending = None
    return out


def _crossref_episodes(settled, pi, window_ms):
    """Returns to the same figure with text read in between, within a window."""
    episodes = []
    by_fig = defaultdict(list)
    for i, v in enumerate(settled):
        if v['kind'] == 'visual':
            by_fig[v['block']].append(i)
    for fig, positions in by_fig.items():
        chain = [positions[0]]
        for p in positions[1:]:
            prev = chain[-1]
            between = settled[prev + 1:p]
            if between and any(x['kind'] == 'text' for x in between) and \
                    settled[p]['start'] - settled[prev]['end'] <= window_ms:
                chain.append(p)
            else:
                if len(chain) > 1:
                    episodes.append(_episode(fig, chain, settled, pi))
                chain = [p]
        if len(chain) > 1:
            episodes.append(_episode(fig, chain, settled, pi))
    return episodes


def _episode(fig, chain, settled, pi):
    texts = []
    for a, b in zip(chain, chain[1:]):
        texts += [x['block'] for x in settled[a + 1:b] if x['kind'] == 'text']
    texts = list(dict.fromkeys(texts))
    citing = pi['cites'].get(fig, set())
    return {
        'kind': 'cross_reference', 'figure': fig, 'label': pi['by_id'][fig].get('label'),
        'returns': len(chain) - 1, 'text_blocks': texts,
        'text_cites_figure': [t for t in texts if t in citing],
        'start': settled[chain[0]]['start'], 'end': settled[chain[-1]]['end'],
        'figure_ms': sum(settled[i]['active_ms'] for i in chain),
    }


def _lookbacks(settled, pi, min_blocks):
    """A settled jump back of at least `min_blocks`, and whether the reader came
    back to (near) where they left within the next three visits."""
    out = []
    for i in range(1, len(settled)):
        a, b = settled[i - 1], settled[i]
        if a['index'] - b['index'] >= min_blocks:
            returned = any(abs(x['index'] - a['index']) <= 1 for x in settled[i + 1:i + 4])
            out.append({'kind': 'look_back', 'from': a['block'], 'to': b['block'],
                        'distance': a['index'] - b['index'], 'to_kind': b['kind'],
                        'returned': returned, 'start': b['start'], 'end': b['end'],
                        'cited': b['block'] in pi['cites'] and a['block'] in pi['cites'][b['block']]})
    return out


def analyse(events, paper, params=None, category_overrides=None, annotations=None):
    """All measures for one participant reading one paper."""
    p = _params(params)
    pi = paper_index(paper, category_overrides)
    events = sorted(events, key=lambda e: (e['t_client'], e.get('seq', 0)))
    visits = build_visits(events, pi)
    settled = settle(visits, p['settle_ms'])

    m = Counter()
    nav = [e for e in events if e['type'] == 'focus' and (e.get('data') or {}).get('method')
           not in ('start', 'restore')]
    m['focus_changes'] = len(nav)
    for e in nav:
        d = e.get('data') or {}
        m['focus_backward'] += d.get('dir') == 'backward'
        m['focus_forward'] += d.get('dir') == 'forward'
        m[f"via_{d.get('method', 'other')}"] += 1
    m.update(_transition_counts(settled, pi, 'settled_'))

    # Revisits
    seen, fig_seen = set(), set()
    for v in settled:
        if v['block'] in seen:
            m['revisits'] += 1
            if v['kind'] == 'visual':
                m['figure_revisits'] += 1
        seen.add(v['block'])
    for v in settled:
        if v['kind'] == 'visual':
            fig_seen.add(v['block'])

    # Text-figure transitions between settled visits
    for a, b in zip(settled, settled[1:]):
        if a['kind'] == 'text' and b['kind'] == 'visual':
            m['text_to_figure'] += 1
            if a['block'] in pi['cites'].get(b['block'], ()):
                m['text_to_figure_cited'] += 1
            elif a['section'] == b['section']:
                m['text_to_figure_same_section'] += 1
        elif a['kind'] == 'visual' and b['kind'] == 'text':
            m['figure_to_text'] += 1
            if b['block'] in pi['cites'].get(a['block'], ()):
                m['figure_to_text_cited'] += 1

    # Scroll, zoom, search, references, annotations
    zooms = []
    for e in events:
        d = e.get('data') or {}
        if e['type'] == 'scroll':
            m['scroll_px'] += abs(d.get('dy', 0))
            m['scroll_inner_px'] += abs(d.get('inner', 0))
        elif e['type'] == 'zoom':
            frm, to = d.get('from') or 1, d.get('to') or 1
            mag = abs(math.log2(to / frm)) if frm > 0 and to > 0 else 0
            target = d.get('target', 'figure')
            m[f'zoom_ops_{target}'] += 1
            m[f'zoom_magnitude_{target}'] += mag
            zooms.append({'t': e['t_client'], 'block': e.get('block_id'), 'target': target,
                          'from': frm, 'to': to})
        elif e['type'] == 'search_query':
            m['searches'] += 1
        elif e['type'] == 'ref_click':
            m['ref_clicks'] += 1
            m[f"ref_clicks_{d.get('kind', 'other')}"] += 1
        elif e['type'] == 'figure_open':
            m['figure_viewer_opens'] += 1
        elif e['type'] == 'selection':
            m['text_selections'] += 1

    # Dwell
    dwell_block = Counter()
    viewer_block = Counter()
    for v in visits:
        dwell_block[v['block']] += v['active_ms']
        viewer_block[v['block']] += v['viewer_ms']
    dwell_section, dwell_category, dwell_type = Counter(), Counter(), Counter()
    for bid, ms in dwell_block.items():
        b = pi['by_id'][bid]
        dwell_section[b['section']] += ms
        cat = pi['sections'].get(b['section'], {}).get('category', 'other')
        dwell_category[cat] += ms
        dwell_type['visual' if b['type'] in VISUAL else 'text'] += ms
    active_ms = sum(dwell_block.values())

    # Continuity
    pauses = _pauses(events, p['pause_s'] * 1000)
    resumptions = _resumptions(events)
    sessions = sorted({e['session_id'] for e in events})
    span_ms = (events[-1]['t_client'] - events[0]['t_client']) if events else 0

    # Episodes
    crossrefs = _crossref_episodes(settled, pi, p['crossref_window_s'] * 1000)
    lookbacks = _lookbacks(settled, pi, p['lookback_min_blocks'])
    rereads = [{'kind': 're_reading', 'block': b, 'visits': n,
                'dwell_ms': dwell_block[b]} for b, n in Counter(v['block'] for v in settled).items() if n >= 3]
    long_pauses = [{'kind': 'pause', **x} for x in pauses]
    figure_stats = []
    for b in pi['blocks']:
        if b['type'] not in VISUAL:
            continue
        vs = [v for v in settled if v['block'] == b['id']]
        cited_by = sorted(pi['cites'].get(b['id'], ()), key=lambda x: pi['idx'][x])
        first_cite = next((v['start'] for v in settled if v['block'] in cited_by), None)
        figure_stats.append({
            'block': b['id'], 'label': b.get('label'), 'type': b['type'],
            'visits': len(vs), 'dwell_ms': dwell_block.get(b['id'], 0.0),
            'viewer_ms': viewer_block.get(b['id'], 0.0),
            'zoom_ops': sum(1 for z in zooms if z['block'] == b['id'] and z['target'] == 'figure'),
            'cited_by': cited_by,
            'first_visit_before_citing_text': (vs[0]['start'] < first_cite) if (vs and first_cite) else None,
        })
    word_rate = []
    for v in settled:
        b = pi['by_id'][v['block']]
        if b['type'] == 'paragraph' and v['active_ms'] > 0 and b.get('words'):
            word_rate.append(b['words'] / (v['active_ms'] / 60000))

    n_blocks = len(pi['blocks'])
    n_visual = sum(1 for b in pi['blocks'] if b['type'] in VISUAL)
    trans = max(1, m['settled_transitions'])
    summary = {
        # A. navigation
        'block_transitions': m['focus_changes'],
        'backward_transitions': m['focus_backward'],
        'settled_transitions': m['settled_transitions'],
        'settled_backward': m['settled_backward'],
        'settled_jumps': m['settled_jumps'],
        'linearity': round(1 - (m['settled_backward'] + m['settled_jumps']) / trans, 3) if m['settled_transitions'] else None,
        'revisits': m['revisits'],
        'coverage': round(len({v['block'] for v in settled}) / n_blocks, 3) if n_blocks else 0,
        'scroll_px': round(m['scroll_px']),
        'scroll_inner_px': round(m['scroll_inner_px']),
        'zoom_ops_text': m['zoom_ops_text'],
        'zoom_ops_figure': m['zoom_ops_figure'],
        'zoom_magnitude_text': round(m['zoom_magnitude_text'], 2),
        'zoom_magnitude_figure': round(m['zoom_magnitude_figure'], 2),
        'nav_wheel': m['via_wheel'], 'nav_key': m['via_key'], 'nav_click': m['via_click'],
        'nav_outline': m['via_outline'], 'nav_search': m['via_search'], 'nav_ref': m['via_ref'],
        'nav_back': m['via_back'], 'nav_touch': m['via_touch'],
        'searches': m['searches'], 'ref_clicks': m['ref_clicks'],
        # B. text-figure
        'figures_visited': len(fig_seen), 'figures_total': n_visual,
        'figure_revisits': m['figure_revisits'],
        'text_to_figure': m['text_to_figure'], 'text_to_figure_cited': m['text_to_figure_cited'],
        'figure_to_text': m['figure_to_text'], 'figure_to_text_cited': m['figure_to_text_cited'],
        'crossref_episodes': len(crossrefs),
        'crossref_returns': sum(c['returns'] for c in crossrefs),
        'figure_dwell_s': round(dwell_type['visual'] / 1000, 1),
        'figure_viewer_opens': m['figure_viewer_opens'],
        'figure_share': round(dwell_type['visual'] / active_ms, 3) if active_ms else None,
        # C. continuity
        'sessions': len(sessions),
        'span_min': round(span_ms / 60000, 1),
        'active_min': round(active_ms / 60000, 1),
        'pauses': sum(1 for x in pauses if not x['between_sessions']),
        'pause_total_min': round(sum(x['ms'] for x in pauses if not x['between_sessions']) / 60000, 1),
        'median_resumption_s': _median([r['latency_ms'] / 1000 for r in resumptions]),
        'resumptions_with_lookback': sum(1 for r in resumptions if r['went_back_60s']),
        'median_words_per_min': _median(word_rate),
        'annotations': len(annotations or []),
    }
    return {
        'params': p,
        'summary': summary,
        'dwell': {
            'block': {k: round(v) for k, v in dwell_block.items()},
            'section': {k: round(v) for k, v in dwell_section.items()},
            'category': {k: round(v) for k, v in dwell_category.items()},
        },
        'figures': figure_stats,
        'visits': [{k: v[k] for k in ('block', 'index', 'type', 'kind', 'start', 'end', 'active_ms',
                                       'method', 'section', 'viewer_ms')} for v in visits],
        'settled': [{k: v[k] for k in ('block', 'index', 'kind', 'start', 'end', 'active_ms')} for v in settled],
        'pauses': pauses,
        'resumptions': resumptions,
        'zooms': zooms,
        'episodes': _number(crossrefs + lookbacks + rereads + long_pauses),
    }


def _number(episodes):
    episodes = sorted(episodes, key=lambda e: e.get('start') or 0)
    for i, e in enumerate(episodes, 1):
        e['id'] = f'E{i}'
    return episodes


def _median(values):
    values = sorted(values)
    if not values:
        return None
    n = len(values)
    mid = values[n // 2] if n % 2 else (values[n // 2 - 1] + values[n // 2]) / 2
    return round(mid, 1)


def live_state(events_tail, paper):
    """Cheap per-participant state for the live dashboard from recent events."""
    if not events_tail:
        return {}
    last_focus = next((e for e in reversed(events_tail) if e['type'] == 'focus'), None)
    block = last_focus.get('block_id') if last_focus else None
    pi_blocks = {b['id']: b for b in paper['blocks']} if paper else {}
    b = pi_blocks.get(block)
    return {'block': block, 'block_index': b and paper['blocks'].index(b),
            'block_type': b and b['type'], 'section': b and b['section'],
            'label': b and b.get('label')}
