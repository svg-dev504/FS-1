"""From raw reader events to the study's measures.

Everything here is plain code over the event log, so every number is
reproducible from the export. Definitions follow the study plan's three
measure groups: A document navigation, B text-figure navigation, C reading
continuity. web/js/analytics.js is a line-by-line port (tests/js/parity.mjs
checks both give the same results).

Vocabulary
    layout          the reader is one scrolling page with the paper's sections
                    listed beside it. Each participant reads in one column
                    (like arXiv's web page) or two columns on pages (like the
                    PDF). Nothing is measured by page in the dashboard; the
                    page fields below are kept for two-column readings and for
                    readings made with the earlier page-turning reader, and are
                    None for one column.
    page            two columns only: the page under the reading line, logged
                    when it changes (with the range of blocks on it).
    section jump    picking a section in the list beside the paper; logged
                    with where it went, where it came from, and the distance
                    in sections (negative: back).
    passage         a block (paragraph, figure, table, equation, ...). One
                    passage is in focus (marked by a card): the one under the
                    reading line. Every focus event logs it, how the focus
                    moved (wheel, key, touch, scrollbar; 'list' with via
                    'list' after a section jump) and its section.
    visit           a stretch of time one page is shown (page visit) or one
                    passage is in focus (passage visit).
    active time     time the reader is visible and not idle (the reader's own
                    idle detector: no input for idle_seconds).
    settled visit   a visit with at least `settle_ms` of active time; shorter
                    ones are flipping through. Moves between pages are
                    counted between settled visits. A passage *read again* is
                    a settled visit to a passage that already had one.
    figure          a figure, table or algorithm block. A figure is on a page
                    if its block is in that page's range; a page *mentions*
                    a figure if a block on it links to the figure.
    text -> figure  a settled move from a page that mentions figure F (and
                    does not show it) to a page that shows F; figure -> text
                    the other way round.
    sitting         one session: from opening the paper to closing it (or
                    leaving the page). Between sittings is a break.
    pause           within a sitting, a gap of more than `pause_s` between
                    interaction events. Inactivity is not loss of attention:
                    these measure *interaction continuity*.
"""

import datetime
import math
import re
from collections import Counter

# Figures are the visual units. A figure's caption is a unit of its own (type
# 'caption', right after the figure), so going between a figure and its caption
# is a move like any other. Tables and algorithms are read as text.
VISUAL = {'figure'}
NON_INTERACTION = {'heartbeat', 'session_end', 'visibility', 'idle_start', 'window', 'resize', 'view'}
NOT_A_START = {'session_start', 'figure_close', 'familiarity', 'resize', 'window', 'help'}
AUTO = {'start', 'restore', 'layout'}
DEFAULTS = {'settle_ms': 1500, 'pause_s': 120, 'lookback_min_pages': 2}
DAY = 86400000


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _params(params):
    p = dict(DEFAULTS)
    for k, v in (params or {}).items():
        if k in p and v is not None and v != '':
            p[k] = float(v) if not float(v).is_integer() else int(float(v))
    return p


def split_captions(paper):
    """The paper with each figure's caption as its own unit after the figure.
    Papers loaded by the website are split already (web/js/paper.js); this
    does the same from the stored caption text, and leaves split papers as
    they are."""
    blocks = paper.get('blocks') or []
    if any(b.get('type') == 'caption' for b in blocks):
        return paper
    out = []
    for b in blocks:
        cap = (b.get('caption') or '').strip() if b.get('type') == 'figure' else ''
        if not cap:
            out.append(b)
            continue
        words = len(cap.split())
        out.append(dict(b, words=max(0, (b.get('words') or 0) - words)))
        out.append({'id': f"{b['id']}:cap", 'type': 'caption', 'of': b['id'], 'section': b.get('section'),
                    'label': f"{b['label']} caption" if b.get('label') else 'Caption',
                    'text': cap, 'caption': None, 'words': words, 'refs': []})
    for i, b in enumerate(out):
        if 'index' in b:
            out[i] = dict(b, index=i)
    return dict(paper, blocks=out)


def paper_index(paper, category_overrides=None):
    paper = split_captions(paper)
    blocks = paper['blocks']
    idx = {b['id']: i for i, b in enumerate(blocks)}
    sections = {s['id']: dict(s) for s in paper.get('sections', [])}
    for sid, cat in (category_overrides or {}).items():
        if sid in sections:
            sections[sid]['category'] = cat
    cites = {}      # visual block -> text blocks citing it
    for b in blocks:
        for r in b.get('refs', []):
            if r.get('kind') in VISUAL:
                cites.setdefault(r['target'], set()).add(b['id'])
    return {'blocks': blocks, 'idx': idx, 'by_id': {b['id']: b for b in blocks},
            'sections': sections, 'cites': cites}


SEC_NUM = re.compile(r'^((?:[0-9]+|[A-Z])(?:\.[0-9]+)*)\.?\s')
MOVE_COUNTS = {'next': 'moves_next', 'skip_ahead': 'moves_skip_ahead', 'back': 'moves_back', 'to_figure': 'moves_to_figure',
               'to_text': 'moves_to_text', 'figure_caption': 'figure_caption_switches', 'figure_to_figure': 'moves_figure_to_figure'}


def _short(t, n=28):
    t = ' '.join((t or '').split())
    return t if len(t) <= n else t[:n - 1].rstrip() + '…'


def unit_names(pi):
    """Where each unit is, in the words a reader of the paper would use:
    '§3.2 ¶4' for text (tables, equations and lists are passages of their
    section), the figure's own label for a figure, '<figure> caption' for its
    caption. Unnumbered sections go by the nearest numbered one and their title."""
    secs = pi['sections']

    def num(sid):
        s = secs.get(sid)
        mt = SEC_NUM.match(s.get('title') or '') if s else None
        if mt and (mt.group(1)[0] in '0123456789' or s.get('category') == 'appendix'):
            return mt.group(1)
        return None

    def sec_name(sid):
        s = secs.get(sid)
        if s is None:
            return ''
        if num(sid):
            return '§' + num(sid)
        up, seen = s.get('parent'), set()
        while up in secs and up not in seen:
            seen.add(up)
            if num(up):
                return f"§{num(up)} · {_short(s.get('title'))}"
            up = secs[up].get('parent')
        return _short(s.get('title'))

    count, figs, out = Counter(), 0, {}
    for b in pi['blocks']:
        sid, t, label = b.get('section'), b['type'], (b.get('label') or '').strip()
        sn = sec_name(sid)
        para = None
        if t == 'figure':
            figs += 1
            bare = not label or re.match(r'^\(?[a-zA-Z0-9]\)?$', label)
            name, kind = (f'Unlabelled figure {figs}' if bare else label), 'figure'
        elif t == 'caption':
            fig = out.get(b.get('of'))
            name, kind = (f"{fig['name']} caption" if fig else label or 'Caption'), 'caption'
        else:
            count[sid] += 1
            para = count[sid]
            name, kind = f'{sn} ¶{para}'.strip(), 'text'
            if t in ('table', 'algorithm', 'equation') and label:
                name += f' · {label}'
        out[b['id']] = {'name': name, 'kind': kind, 'section': sid, 'para': para, 'of': b.get('of'),
                        'index': pi['idx'][b['id']]}
    text_n = 0
    for b in pi['blocks']:
        if out[b['id']]['kind'] == 'text':
            text_n += 1
            out[b['id']]['text_n'] = text_n
    return out


def traversal(events, pi, pvisits, settle_ms, sitting_of):
    """Every settled move of the focus, in order, like the moves of a game:
    which unit, on which page, in which sitting, and what kind of move it was
    from the unit before (next, skip ahead, back, to a figure, back to the
    text, between a figure and its caption). A visit counts once it is held
    for settle_ms; a new sitting always starts a new entry."""
    names = unit_names(pi)
    held = []
    for v in pvisits:
        if v['active_ms'] < settle_ms or v['block'] not in names:
            continue
        if held and held[-1]['block'] == v['block'] and held[-1]['session'] == v['session']:
            held[-1]['active_ms'] += v['active_ms']
            held[-1]['end'] = v['end']
            continue
        held.append(dict(v))
    pages = [(e['t_client'], e['session_id'], (e.get('data') or {})['page']) for e in events
             if e['type'] == 'page' and _is_int((e.get('data') or {}).get('page'))]
    last_page, j = {}, 0
    out, prev, last_text_sec, has_text = [], None, None, False
    for v in held:
        while j < len(pages) and pages[j][0] <= v['start']:
            last_page[pages[j][1]] = pages[j][2]
            j += 1
        u = names[v['block']]
        page = last_page.get(v['session'])
        x = {'n': len(out) + 1, 'start': v['start'], 'end': v['end'], 'active_ms': round(v['active_ms']),
             'sitting': sitting_of.get(v['session']), 'page': page, 'block': v['block'], 'unit': u['name'],
             'kind': u['kind'], 'section': u['section'], 'move': 'start', 'dir': None, 'distance': None,
             'section_change': False, 'page_change': False, 'mentioned': None, 'figure': None,
             'via': 'list' if v.get('method') == 'list' else None}
        if prev is not None:
            pu = names[prev['block']]
            x['distance'] = u['index'] - pu['index']
            x['dir'] = 'forward' if x['distance'] > 0 else 'back'
            x['page_change'] = page != prev['page']
            if x['sitting'] != prev['sitting']:
                x['move'] = 'resume'
            elif {pu['kind'], u['kind']} == {'figure', 'caption'} and (u['of'] == prev['block'] or pu['of'] == v['block']):
                x['move'] = 'figure_caption'
            elif pu['kind'] == 'text' and u['kind'] != 'text':
                x['move'] = 'to_figure'
            elif pu['kind'] != 'text' and u['kind'] == 'text':
                x['move'] = 'to_text'
            elif pu['kind'] != 'text':
                x['move'] = 'figure_to_figure'
            else:
                step = u['text_n'] - pu['text_n']
                x['move'] = 'next' if step == 1 else 'skip_ahead' if step > 1 else 'back'
            # between text and a figure: does the passage mention that figure?
            if x['move'] in ('to_figure', 'to_text'):
                text_b, fig_u, fig_b = (prev['block'], u, v['block']) if x['move'] == 'to_figure' else (v['block'], pu, prev['block'])
                fig = fig_u['of'] if fig_u['kind'] == 'caption' else fig_b
                refs = pi['by_id'].get(text_b, {}).get('refs') or []
                x['mentioned'] = any(r.get('target') == fig for r in refs)
                x['figure'] = fig
        if u['kind'] == 'text':
            x['section_change'] = has_text and u['section'] != last_text_sec
            last_text_sec, has_text = u['section'], True
        out.append(x)
        prev = x
    return out


def _top_figure(figures, names, field, key):
    """The figure with the highest count in field (the first in the paper on
    a tie), as {key: its name, key_n: the count, key_tied: how many figures
    share that count}; None when every count is 0."""
    best = None
    for f in figures:
        if f[field] and (best is None or f[field] > best[field]):
            best = f
    tied = sum(1 for f in figures if best and f[field] == best[field])
    return {key: names[best['block']]['name'] if best else None, key + '_n': best[field] if best else 0, key + '_tied': tied}


def traversal_text(moves):
    """The moves as one line: units joined by arrows, [p.N] where a new page
    starts, [sitting N] where the paper was opened again, [list] where the
    reader got there by picking a section in the list of sections."""
    parts = []
    for x in moves:
        marks = []
        if x['move'] == 'resume':
            marks.append(f"[sitting {x['sitting']}]")
        if x['page'] is not None and (x['move'] in ('start', 'resume') or x['page_change']):
            marks.append(f"[p.{x['page']}]")
        if x.get('via') == 'list':
            marks.append('[list]')
        parts.append(' '.join(marks + [x['unit']]))
    return ' → '.join(parts)


def page_info(events, pi):
    """What is on each page, from the block range logged with each page event."""
    ranges = {}
    n_pages = 0
    for e in events:
        d = e.get('data') or {}
        if e['type'] in ('session_start', 'page') and _is_int(d.get('n_pages')):
            n_pages = max(n_pages, d['n_pages'])
        if e['type'] != 'page' or not _is_int(d.get('page')):
            continue
        rg = d.get('range')
        if isinstance(rg, list) and len(rg) == 2 and _is_int(rg[0]) and _is_int(rg[1]):
            ranges[d['page']] = rg
        elif d['page'] not in ranges:
            ranges[d['page']] = None
    info = {}
    for p, rg in ranges.items():
        figures, cites = [], set()
        if rg:
            for i in range(max(0, rg[0]), min(rg[1], len(pi['blocks']) - 1) + 1):
                b = pi['blocks'][i]
                if b['type'] in VISUAL:
                    figures.append(b['id'])
                for r in b.get('refs', []):
                    if r.get('kind') in VISUAL:
                        cites.add(r['target'])
        info[p] = {'range': rg, 'figures': figures, 'cites': cites}
    for p in ranges:
        n_pages = max(n_pages, p)
    return info, n_pages


def _page_key(e, d):
    return d['page'] if e['type'] == 'page' and _is_int(d.get('page')) else None


def _focus_key(e, d):
    return e.get('block_id') if e['type'] == 'focus' and e.get('block_id') else None


def build_visits(events):
    """Cut the events into page visits with active (visible, not idle) time."""
    return _visits(events, _page_key, 'page')


def build_passage_visits(events):
    """Cut the events into passage visits (the passage in focus) with active time."""
    return _visits(events, _focus_key, 'block')


def _visits(events, key_of, field):
    visits = []
    current = None
    active = False
    last_t = None
    session = object()

    def close(t):
        nonlocal current
        if current is not None:
            if active and last_t is not None:
                current['active_ms'] += max(0, t - last_t)
            current['end'] = t
            visits.append(current)
            current = None

    def tick(t):
        nonlocal last_t
        if current is not None and active and last_t is not None:
            current['active_ms'] += max(0, t - last_t)
        last_t = t

    for e in events:
        t, typ, data = e['t_client'], e['type'], e.get('data') or {}
        if e['session_id'] != session:
            if current is not None:
                close(last_t if last_t is not None else t)
            session = e['session_id']
            active = True
            last_t = t
        tick(t)
        key = key_of(e, data)
        if key is not None:
            if current is not None and current[field] == key:
                continue
            close(t)
            current = {field: key, 'start': t, 'end': t, 'active_ms': 0,
                       'method': data.get('method'), 'session': session}
            last_t = t
        elif typ == 'idle_start' or (typ == 'visibility' and data.get('state') == 'hidden'):
            active = False
        elif typ == 'idle_end' or (typ == 'visibility' and data.get('state') == 'visible'):
            active = True
        elif typ == 'session_end':
            close(t)
            active = False
    if current is not None:
        close(last_t)
    return visits


def settle(visits, settle_ms, field='page'):
    out = []
    for v in visits:
        if v['active_ms'] < settle_ms:
            continue
        if out and out[-1][field] == v[field]:
            out[-1]['active_ms'] += v['active_ms']
            out[-1]['end'] = v['end']
            continue
        out.append(dict(v))
    return out


# What was on screen ('view' events, logged each time the screen stops
# moving; in two columns the only record of where they read, since there is no
# card). A screen is a view held at least settle_ms of active time. A unit is
# *on* a screen when at least half of it is visible or it fills at least 40% of
# the screen's height. y, h: where the screen is in the paper and how much of
# it it shows (fractions of the paper's length).
ON_SCREEN = {'unit_share': 0.5, 'screen_share': 0.4}


def build_view_visits(events):
    """Cut the events into views (what was on screen), each with its active time."""
    k = [0]

    def key_of(e, d):
        if e['type'] != 'view':
            return None
        k[0] += 1
        return k[0]
    return _visits(events, key_of, 'n')


def screens_of(events, pi, settle_ms, sitting_of):
    views = [e for e in events if e['type'] == 'view']
    vvisits = build_view_visits(events)
    type_of = {b['id']: b['type'] for b in pi['blocks']}
    sec_of = {b['id']: b.get('section') for b in pi['blocks']}
    screens = []
    for v in vvisits:
        if v['active_ms'] < settle_ms:
            continue
        e = views[v['n'] - 1]
        d = e.get('data') or {}
        if not _is_num(d.get('y')) or not _is_num(d.get('h')) or d['h'] <= 0:
            continue
        units = [u for u in (d.get('units') if isinstance(d.get('units'), list) else [])
                 if isinstance(u, list) and len(u) >= 3 and u[0] in type_of and _is_num(u[1]) and _is_num(u[2])]
        if not units:
            continue
        on = [u[0] for u in units if u[1] >= ON_SCREEN['unit_share'] or u[2] >= ON_SCREEN['screen_share']]
        top = e.get('block_id') if e.get('block_id') in type_of else units[0][0]
        screens.append({'start': v['start'], 'end': v['end'], 'active_ms': v['active_ms'], 'session': v['session'],
                        'sitting': sitting_of.get(v['session']), 'y': d['y'], 'h': d['h'], 'top': top, 'section': sec_of.get(top),
                        'units': on, 'figures': [i for i in on if type_of[i] in VISUAL], 'tables': [i for i in on if type_of[i] == 'table'],
                        'weights': [(u[0], u[2]) for u in units]})
    # moves of the screen, and moves back up the paper (by more than a quarter of a screen)
    moves = back = 0
    for i in range(1, len(screens)):
        a, b = screens[i - 1], screens[i]
        if a['session'] != b['session']:
            continue
        moves += 1
        if a['y'] - b['y'] > 0.25 * b['h']:
            back += 1
    # going back: to a part of the paper entirely above the furthest screen read
    # so far, until they come back to it (or the sitting ends). What it brings on
    # screen that was not on the furthest screen is what they went back to.
    go_backs = []
    frontier = front = ep = None
    for s in screens:
        if ep is not None and (s['session'] != ep['session'] or s['y'] + s['h'] >= ep['frontier']):
            ep['returned'] = s['session'] == ep['session']
            go_backs.append(ep)
            ep = None
        if ep is None and frontier is not None and s['y'] + s['h'] < frontier:
            ep = {'kind': 'go_back', 'session': s['session'], 'frontier': frontier, 'from_block': front['top'], 'from_section': front['section'],
                  'to_block': s['top'], 'to_section': s['section'], 'start': s['start'], 'end': s['end'], 'ms': 0, 'screens': 0,
                  'screens_back': 0, 'figures': [], 'tables': [], 'returned': False}
        if ep is not None:
            ep['end'] = s['end']
            ep['ms'] += s['active_ms']
            ep['screens'] += 1
            ep['screens_back'] = max(ep['screens_back'], (ep['frontier'] - s['y']) / s['h'])
            for f in s['figures']:
                if f not in front['figures'] and f not in ep['figures']:
                    ep['figures'].append(f)
            for t in s['tables']:
                if t not in front['tables'] and t not in ep['tables']:
                    ep['tables'].append(t)
        if frontier is None or s['y'] > frontier:
            frontier, front = s['y'], s
    if ep is not None:
        go_backs.append(ep)
    for g in go_backs:
        g['screens_back'] = round(g['screens_back'], 1)
        del g['frontier'], g['session']

    def on_screen(uid, field):
        ms = appear = 0
        was = False
        for s in screens:
            is_on = uid in s[field]
            if is_on:
                ms += s['active_ms']
            if is_on and not was:
                appear += 1
            was = is_on
        return {'view_ms': ms, 'view_returns': max(0, appear - 1), 'go_backs': sum(1 for g in go_backs if uid in g[field])}

    # time per section: each screen's time shared among the sections on it, by the height they take
    sec_ms = Counter()
    for s in screens:
        total = sum(w for _, w in s['weights'])
        if total <= 0:
            continue
        for uid, w in s['weights']:
            sec_ms[sec_of.get(uid)] += (s['active_ms'] * w) / total
    seen = {u for s in screens for u in s['units']}
    return {'vvisits': vvisits, 'screens': screens, 'moves': moves, 'back': back, 'go_backs': go_backs,
            'on_screen': on_screen, 'sec_ms': sec_ms, 'seen': seen}


def section_order(events, pi, moves, screens):
    """The order the sections were read in.

    A step is a stretch spent in one section: with the card, the passages held
    in focus at least settle_ms; with no card (two columns), the screens held
    at least settle_ms, each counted for the section that takes most of the
    screen's height. Steps in a row in the same section are one. Only sections
    with passages of their own count. Every change of section is one of:
        next    on to a section not read yet, passing over no section left
                unread (reading in order)
        ahead   on to a section not read yet, passing over sections not read yet
        back    to an earlier section (read_before: it had been read already)
        return  on again to a later section that had been read already
    A section is read once a step was spent in it (in two columns: once it was
    on a screen held at least settle_ms). via: 'list' when a section was picked
    in the list of sections between the two steps (from 1.5 s before the first
    ends to 1 s after the second starts), otherwise 'scroll'.
    """
    order = {}
    for b in pi['blocks']:
        sid = b.get('section')
        if sid is not None and sid not in order:
            order[sid] = len(order)
    lst = list(order)
    sec_of = {b['id']: b.get('section') for b in pi['blocks']}
    basis = 'card' if moves else 'screen' if screens else None
    steps = []
    if basis == 'card':
        for x in moves:
            steps.append({'section': x.get('section'), 'start': x['start'], 'end': x['end'], 'active_ms': x['active_ms'],
                          'sitting': x.get('sitting'), 'seen': [x.get('section')]})
    elif basis == 'screen':
        for sc in screens:
            by = {}
            for uid, w in sc['weights']:
                sid = sec_of.get(uid)
                if sid in order:
                    by[sid] = by.get(sid, 0) + w
            top = None
            for sid, w in by.items():
                if top is None or w > by[top]:
                    top = sid
            steps.append({'section': top, 'start': sc['start'], 'end': sc['end'], 'active_ms': sc['active_ms'],
                          'sitting': sc.get('sitting'), 'seen': [sec_of.get(uid) for uid in sc['units']]})
    picks = [e['t_client'] for e in events if e['type'] == 'section_jump']
    seen, runs, changes = set(), [], []
    for st in steps:
        if st['section'] not in order:
            continue
        last = runs[-1] if runs else None
        if last is not None and last['section'] == st['section']:
            last['end'] = st['end']
            last['active_ms'] += st['active_ms']
        else:
            if last is not None:
                oa, ob, before = order[last['section']], order[st['section']], st['section'] in seen
                skipped = 0
                if ob < oa:
                    kind = 'back'
                elif before:
                    kind = 'return'
                else:
                    skipped = sum(1 for k in range(oa + 1, ob) if lst[k] not in seen)
                    kind = 'ahead' if skipped else 'next'
                via = 'list' if any(last['end'] - 1500 <= t <= st['start'] + 1000 for t in picks) else 'scroll'
                changes.append({'t': st['start'], 'sitting': st['sitting'], 'from': last['section'], 'to': st['section'],
                                'kind': kind, 'read_before': before, 'skipped': skipped, 'via': via})
            runs.append({'section': st['section'], 'start': st['start'], 'end': st['end'], 'active_ms': st['active_ms'],
                         'sitting': st['sitting']})
        for sid in st['seen']:
            if sid in order:
                seen.add(sid)
    for r in runs:
        r['active_ms'] = round(r['active_ms'])
    return {'basis': basis, 'runs': runs, 'changes': changes, 'n_sections': len(order)}


def _order_summary(SO):
    """The order measures, from section_order."""
    ch = SO['changes']
    jumps = [c for c in ch if c['kind'] != 'next']

    def n(f):
        return sum(1 for c in ch if f(c))
    in_order = n(lambda c: c['kind'] == 'next')
    return {
        'reading_basis': SO['basis'], 'sections_total': SO['n_sections'], 'sections_read': len({r['section'] for r in SO['runs']}),
        'section_moves': len(ch), 'in_order_moves': in_order, 'in_order_share': round(in_order / len(ch), 3) if ch else None,
        'read_in_order': in_order == len(ch) if ch else None,
        'jumps': len(jumps), 'jumps_back': n(lambda c: c['kind'] == 'back'), 'jumps_ahead': n(lambda c: c['kind'] == 'ahead'),
        'jumps_return': n(lambda c: c['kind'] == 'return'),
        'jumps_list': sum(1 for c in jumps if c['via'] == 'list'), 'jumps_scroll': sum(1 for c in jumps if c['via'] == 'scroll'),
        'back_to_read': n(lambda c: c['kind'] == 'back' and c['read_before']),
        'back_to_read_scroll': n(lambda c: c['kind'] == 'back' and c['read_before'] and c['via'] == 'scroll'),
        'back_to_read_list': n(lambda c: c['kind'] == 'back' and c['read_before'] and c['via'] == 'list'),
    }


def _is_interaction(e):
    return (e['type'] not in NON_INTERACTION and e['type'] != 'session_start'
            and not (e['type'] == 'page' and (e.get('data') or {}).get('method') in AUTO))


def _sittings(events, pvisits):
    """One sitting = one session: from opening the paper to closing it."""
    by = {}
    page = None
    for e in events:
        t, d = e['t_client'], e.get('data') or {}
        if e['session_id'] not in by:
            by[e['session_id']] = {'session': e['session_id'], 'start': t, 'end': t, 'tz': 0, 'first_page': None,
                                   'last_page': None, 'turns': 0, 'active_ms': 0, 'end_reason': None}
            page = None
        s = by[e['session_id']]
        s['end'] = t
        if e['type'] == 'session_start' and _is_num(d.get('tz')):
            s['tz'] = d['tz']
        if e['type'] == 'page' and _is_int(d.get('page')):
            if s['first_page'] is None:
                s['first_page'] = d['page']
            if d.get('method') not in AUTO and d['page'] != page:
                s['turns'] += 1
            s['last_page'] = d['page']
            page = d['page']
        if e['type'] == 'session_end':
            s['end_reason'] = d.get('reason')
    for v in pvisits:
        if v['session'] in by:
            by[v['session']]['active_ms'] += v['active_ms']
    out = list(by.values())
    for k, s in enumerate(out):
        s['n'] = k + 1
        s['day'] = math.floor((s['start'] + s['tz'] * 60000) / DAY)
        s['date'] = (datetime.date(1970, 1, 1) + datetime.timedelta(days=s['day'])).isoformat()
        s['break_before_ms'] = max(0, s['start'] - out[k - 1]['end']) if k else None
    return out


def _pauses(events, pause_ms):
    out = []
    prev, page = None, None
    for e in events:
        d = e.get('data') or {}
        if e['type'] == 'page' and _is_int(d.get('page')):
            page = d['page']
        if not _is_interaction(e):
            continue
        if prev and prev['session_id'] == e['session_id'] and e['t_client'] - prev['t_client'] > pause_ms:
            out.append({'start': prev['t_client'], 'end': e['t_client'], 'ms': e['t_client'] - prev['t_client'],
                        'page': prev['page']})
        prev = {'session_id': e['session_id'], 't_client': e['t_client'], 'page': page}
    return out


def _resumptions(events):
    """Time from opening the paper again (a new sitting) or coming back to the
    tab, to the first action. The very first opening is not a resumption."""
    back_times = [e['t_client'] for e in events if e['type'] in ('page', 'section_jump')
                  and (e.get('data') or {}).get('method') not in AUTO and (e.get('data') or {}).get('dir') == 'backward']
    out = []
    pending, first, page = None, True, None
    for e in events:
        typ, data = e['type'], e.get('data') or {}
        if typ == 'page' and _is_int(data.get('page')):
            page = data['page']
        if typ == 'session_start' or (typ == 'visibility' and data.get('state') == 'visible'):
            if typ == 'session_start' and first:
                first = False
                pending = None
                continue
            pending = {'at': e['t_client'], 'why': 'sitting' if typ == 'session_start' else 'return', 'page': page}
            continue
        if pending and _is_interaction(e) and typ not in NOT_A_START:
            back = any(pending['at'] <= t <= pending['at'] + 60000 for t in back_times)
            out.append({**pending, 'page': page if pending['why'] == 'sitting' else pending['page'],
                        'latency_ms': e['t_client'] - pending['at'], 'went_back_60s': back})
            pending = None
    return out


def _median(values):
    values = sorted(values)
    if not values:
        return None
    n = len(values)
    return values[n // 2] if n % 2 else (values[n // 2 - 1] + values[n // 2]) / 2


def _med(values):
    v = _median(values)
    return None if v is None else round(v, 1)


def analyse(events, paper, params=None, category_overrides=None, annotations=None):
    """All measures for one participant reading one paper."""
    p = _params(params)
    pi = paper_index(paper, category_overrides)
    events = sorted(events, key=lambda e: (e['t_client'], e.get('seq') or 0))
    info, n_pages = page_info(events, pi)
    empty = {'range': None, 'figures': [], 'cites': set()}

    def on(page):
        return info.get(page, empty)

    visits = build_visits(events)
    settled = settle(visits, p['settle_ms'])
    m = Counter()

    # A. page turns: every turn the reader made (quick flips included)
    for e in events:
        d = e.get('data') or {}
        if (e['type'] != 'page' or not _is_int(d.get('page')) or d.get('method') in AUTO
                or not _is_int(d.get('from')) or d['from'] == d['page']):
            continue
        dist = d['page'] - d['from']
        m['page_turns'] += 1
        m['forward_turns' if dist > 0 else 'backward_turns'] += 1
        if abs(dist) > 1:
            m['page_jumps'] += 1
        m[f"via_{d.get('method') or 'other'}"] += 1
    # ... and settled moves: between pages held at least settle_ms
    for i in range(1, len(settled)):
        d = settled[i]['page'] - settled[i - 1]['page']
        m['settled_turns'] += 1
        if d < 0:
            m['settled_backward'] += 1
    seen = set()
    for v in settled:
        if v['page'] in seen and v['method'] != 'restore':
            m['page_revisits'] += 1
        seen.add(v['page'])

    # B. text and figures, between settled pages
    pairs = {}      # (figure, text page) -> moves to the figure from that text page
    for i in range(1, len(settled)):
        a, b = settled[i - 1], settled[i]
        A, B = on(a['page']), on(b['page'])
        to_fig = to_text = False
        for f in B['figures']:
            if f not in A['figures'] and f in A['cites']:
                to_fig = True
                key = f'{f}|{a["page"]}'
                pairs.setdefault(key, {'figure': f, 'text_page': a['page'], 'figure_page': b['page'], 'moves': []})
                pairs[key]['moves'].append(b)
        for f in A['figures']:
            if f not in B['figures'] and f in B['cites']:
                to_text = True
        if to_fig:
            m['text_to_figure'] += 1
        if to_text:
            m['figure_to_text'] += 1
    crossrefs = []
    for x in pairs.values():
        if len(x['moves']) < 2:
            continue
        b = pi['by_id'].get(x['figure'])
        crossrefs.append({'kind': 'cross_reference', 'figure': x['figure'], 'label': b.get('label') if b else None,
                          'text_page': x['text_page'], 'figure_page': x['figure_page'], 'returns': len(x['moves']) - 1,
                          'start': x['moves'][0]['start'], 'end': x['moves'][-1]['end']})

    zooms = []
    viewer, opens, fig_zooms, zoom_ins = Counter(), Counter(), Counter(), Counter()
    open_ = None
    for e in events:
        d = e.get('data') or {}
        if e['type'] == 'scroll':
            m['scroll_px'] += abs(d['dist']) if _is_num(d.get('dist')) else abs(d.get('dy') or 0)
            m['wheel_px'] += abs(d['wheel_dy']) if _is_num(d.get('wheel_dy')) else 0
        elif e['type'] == 'zoom':
            frm, to = d.get('from') or 1, d.get('to') or 1
            mag = abs(math.log2(to / frm)) if frm > 0 and to > 0 else 0
            # zooming the whole page, or a figure or a table in the viewer
            target = d.get('target') if d.get('target') in ('figure', 'table') else 'page'
            m[f'zoom_ops_{target}'] += 1
            m[f'zoom_magnitude_{target}'] += mag
            if target != 'page':
                fig_zooms[e.get('block_id')] += 1
            if target != 'page' and _is_num(d.get('from')) and _is_num(d.get('to')) and d['to'] > d['from']:
                m[f'zoom_in_{target}'] += 1
                zoom_ins[e.get('block_id')] += 1
            zooms.append({'t': e['t_client'], 'block': e.get('block_id'), 'target': target, 'from': frm, 'to': to})
        elif e['type'] == 'search_query':
            m['searches'] += 1
        elif e['type'] == 'ref_click':
            m['ref_clicks'] += 1
        elif e['type'] == 'figure_open':
            m['table_viewer_opens' if d.get('type') == 'table' else 'figure_viewer_opens'] += 1
            opens[e.get('block_id')] += 1
            open_ = {'block': e.get('block_id'), 't': e['t_client']}
        elif e['type'] == 'figure_close' and open_:
            viewer[open_['block']] += max(0, e['t_client'] - open_['t'])
            open_ = None
        elif e['type'] == 'session_end':
            open_ = None

    dwell_page = Counter()
    for v in visits:
        dwell_page[v['page']] += v['active_ms']
    # Reading time: while a passage is in focus (and the paper is in view and in use).
    pvisits = build_passage_visits(events)
    # (two columns have no card: reading time is then the time a screen was held)
    time_visits = pvisits if pvisits else build_view_visits(events)
    active_ms = sum(v['active_ms'] for v in time_visits)
    # Only the two-column layout (and the earlier page reader) has pages.
    paged = len(visits) > 0

    def if_paged(v):
        return v if paged else None

    # A. the list of sections: every jump to a section picked there
    jumps = []
    for e in events:
        if e['type'] != 'section_jump':
            continue
        d = e.get('data') or {}
        m['section_jumps'] += 1
        if d.get('dir') == 'backward':
            m['section_jumps_back'] += 1
        elif d.get('dir') == 'forward':
            m['section_jumps_ahead'] += 1
        jumps.append({'t': e['t_client'], 'block': e.get('block_id'), 'from_section': d.get('from_section'),
                      'to_section': d.get('to_section'), 'to_title': d.get('to_title'), 'dir': d.get('dir'),
                      'distance': d['distance'] if _is_int(d.get('distance')) else None})
    jump_to = Counter(j['to_section'] for j in jumps if j['to_section'] is not None)
    top_jump = None
    for sid, k in jump_to.items():
        if top_jump is None or k > top_jump[1]:
            top_jump = (sid, k)

    # A. passages: moves of the focus, time on each passage, passages read again
    for e in events:
        d = e.get('data') or {}
        if e['type'] != 'focus' or not e.get('block_id') or d.get('method') in AUTO or not d.get('from') or d['from'] == e['block_id']:
            continue
        m['passage_moves'] += 1
        if d.get('dir') == 'backward':
            m['passage_back'] += 1
        if d.get('via') not in ('page', 'list') and d.get('method') != 'list':
            m['within_page_moves'] += 1
    psettled = settle(pvisits, p['settle_ms'], 'block')
    dwell_block = Counter()
    for v in pvisits:
        dwell_block[v['block']] += v['active_ms']
    read_count, reread_count = Counter(), Counter()
    for v in psettled:
        if read_count[v['block']] and v['method'] != 'restore':
            m['passage_rereads'] += 1
            reread_count[v['block']] += 1
        read_count[v['block']] += 1
    page_of = {}
    for pg in sorted(info):
        rg = on(pg)['range']
        if rg:
            for i in range(max(0, rg[0]), min(rg[1], len(pi['blocks']) - 1) + 1):
                page_of.setdefault(pi['blocks'][i]['id'], pg)
    sec_of = {b['id']: b.get('section') for b in pi['blocks']}
    sitting_list = _sittings(events, time_visits)
    S = screens_of(events, pi, p['settle_ms'], {s['session']: s['n'] for s in sitting_list})
    moves = traversal(events, pi, pvisits, p['settle_ms'], {s['session']: s['n'] for s in sitting_list})
    SO = section_order(events, pi, moves, S['screens'])
    names = unit_names(pi)
    for x in moves:
        if x['move'] in MOVE_COUNTS:
            m[MOVE_COUNTS[x['move']]] += 1
        if x['move'] not in ('start', 'resume'):
            m['moves'] += 1
        if x['section_change']:
            m['section_changes'] += 1
        if x['mentioned']:
            m[MOVE_COUNTS[x['move']] + '_mentioned'] += 1
    caption_of = {b['of']: b['id'] for b in pi['blocks'] if b['type'] == 'caption' and b.get('of')}
    switches = Counter()
    for x in moves:
        if x['move'] == 'figure_caption':
            switches[x['block'] if x['kind'] == 'figure' else names[x['block']]['of']] += 1
    passages = [{'block': b['id'], 'unit': names[b['id']]['name'], 'type': b['type'], 'section': b.get('section'), 'page': page_of.get(b['id']),
                 'active_ms': round(dwell_block[b['id']]), 'visits': read_count[b['id']], 'rereads': reread_count[b['id']]}
                for b in pi['blocks'] if dwell_block[b['id']] or read_count[b['id']]]
    sec_total, sec_dwell, sec_visits, sec_rereads, sec_read = Counter(), Counter(), Counter(), Counter(), Counter()
    for b in pi['blocks']:
        sec_total[b.get('section')] += 1
        sec_dwell[b.get('section')] += dwell_block[b['id']]
        sec_visits[b.get('section')] += read_count[b['id']]
        sec_rereads[b.get('section')] += reread_count[b['id']]
        if read_count[b['id']]:
            sec_read[b.get('section')] += 1
    sections = [{'section': sid, 'title': s.get('title'), 'level': s.get('level'), 'active_ms': round(sec_dwell[sid]),
                 'passages': sec_total[sid], 'passages_read': sec_read[sid], 'visits': sec_visits[sid], 'rereads': sec_rereads[sid],
                 'screen_ms': round(S['sec_ms'][sid])}
                for sid, s in pi['sections'].items() if sec_total[sid]]
    top = None
    for x in sections:
        if x['active_ms'] > 0 and (top is None or x['active_ms'] > top['active_ms']):
            top = x

    mention_moves = Counter(x['figure'] for x in moves if x['mentioned'])
    figures = []
    for b in pi['blocks']:
        if b['type'] not in VISUAL:
            continue
        pages = sorted(pg for pg in info if b['id'] in on(pg)['figures'])
        cited_on = sorted(pg for pg in info if b['id'] in on(pg)['cites'] and b['id'] not in on(pg)['figures'])
        vs = [v for v in settled if v['page'] in pages]
        screen = sum(v['active_ms'] for v in visits if v['page'] in pages)
        first_cite = next((v for v in settled if v['page'] in cited_on), None)
        figures.append({'block': b['id'], 'label': b.get('label'), 'type': b['type'], 'pages': pages, 'cited_on': cited_on,
                        'visits': len(vs), 'revisits': max(0, len(vs) - 1), 'screen_ms': screen,
                        'viewer_ms': viewer[b['id']], 'viewer_opens': opens[b['id']], 'zoom_ops': fig_zooms[b['id']], 'zoom_ins': zoom_ins[b['id']],
                        'focus_ms': round(dwell_block[b['id']]), 'caption': caption_of.get(b['id']),
                        'caption_ms': round(dwell_block[caption_of[b['id']]]) if b['id'] in caption_of else None,
                        'caption_switches': switches[b['id']],
                        'focus_returns': reread_count[b['id']], 'mentioned_moves': mention_moves[b['id']],
                        'first_seen_before_citing_text': (vs[0]['start'] < first_cite['start'])
                        if vs and first_cite else None, **S['on_screen'](b['id'], 'figures')})

    # B. tables: in focus, enlarged in the viewer, zoomed there
    tables = [{'block': b['id'], 'label': b.get('label'), 'focus_ms': round(dwell_block[b['id']]),
               'focus_returns': reread_count[b['id']], 'viewer_opens': opens[b['id']], 'viewer_ms': viewer[b['id']],
               'zoom_ops': fig_zooms[b['id']], 'zoom_ins': zoom_ins[b['id']], **S['on_screen'](b['id'], 'tables')} for b in pi['blocks'] if b['type'] == 'table']

    # B. repeated cross-referencing: the same passage and figure, moved between
    # (either way, one straight after the other) at least twice
    xref = {}
    for i in range(1, len(moves)):
        x = moves[i]
        if x['move'] not in ('to_figure', 'to_text'):
            continue
        text = moves[i - 1]['block'] if x['move'] == 'to_figure' else x['block']
        key = (text, x['figure'])
        if key not in xref:
            xref[key] = {'kind': 'cross_reference_passage', 'text': text, 'figure': x['figure'], 'moves': 0,
                         'mentioned': x['mentioned'], 'start': x['start'], 'end': x['end']}
        xref[key]['moves'] += 1
        xref[key]['end'] = x['end']
    cross_passage = [c for c in xref.values() if c['moves'] >= 2]

    # C. sittings, breaks between them, pauses within them, resuming
    sittings = sitting_list
    days = {s['day'] for s in sittings}
    breaks = [s['break_before_ms'] for s in sittings[1:]]
    pauses = _pauses(events, p['pause_s'] * 1000)
    resumptions = _resumptions(events)
    last_page = settled[-1]['page'] if settled else None

    lbs = []
    for i in range(1, len(settled)):
        a, b = settled[i - 1], settled[i]
        if a['page'] - b['page'] >= p['lookback_min_pages']:
            returned = any(abs(x['page'] - a['page']) <= 1 for x in settled[i + 1:i + 4])
            lbs.append({'kind': 'look_back', 'from_page': a['page'], 'to_page': b['page'], 'distance': a['page'] - b['page'],
                        'returned': returned, 'start': b['start'], 'end': b['end'],
                        'figure_page': len(on(b['page'])['figures']) > 0
                        and all(f not in on(b['page'])['figures'] for f in on(a['page'])['figures'])})
    visit_count = Counter()
    for v in settled:
        visit_count[v['page']] += 1
    rereads = []
    for pg, n in visit_count.items():
        if n >= 3:
            first = next(v for v in settled if v['page'] == pg)
            rereads.append({'kind': 're_reading', 'page': pg, 'visits': n, 'dwell_ms': dwell_page[pg],
                            'start': first['start'], 'end': first['end']})
    for blk, n in read_count.items():
        if n >= 3:
            first = next(v for v in psettled if v['block'] == blk)
            rereads.append({'kind': 're_reading_passage', 'block': blk, 'section': sec_of.get(blk), 'page': page_of.get(blk),
                            'visits': n, 'dwell_ms': dwell_block[blk], 'start': first['start'], 'end': first['end']})
    brks = []
    for k, s in enumerate(sittings[1:]):
        prev = sittings[k]
        r = next((x for x in resumptions if x['why'] == 'sitting' and s['start'] <= x['at'] <= s['end']), None)
        brks.append({'kind': 'break', 'ms': s['break_before_ms'], 'start': prev['end'], 'end': s['start'],
                     'from_page': prev['last_page'], 'to_page': s['first_page'], 'same_day': prev['day'] == s['day'],
                     'resume_latency_ms': r['latency_ms'] if r else None})
    long_pauses = [{'kind': 'pause', **x} for x in pauses]

    n_visual = sum(1 for b in pi['blocks'] if b['type'] in VISUAL)
    finished = any(e['type'] == 'paper_finish' for e in events)
    nonzero = [v for v in dwell_page.values() if v > 0]
    summary = {
        'layout': 'two' if any(e['type'] == 'session_start' and (e.get('data') or {}).get('layout') == 'two' for e in events)
                  else 'pages' if paged else 'one',
        'n_pages': if_paged(n_pages), 'pages_seen': if_paged(len(seen)), 'coverage': round(len(seen) / n_pages, 3) if n_pages else None,
        'page_turns': if_paged(m['page_turns']), 'forward_turns': if_paged(m['forward_turns']), 'backward_turns': if_paged(m['backward_turns']),
        'page_jumps': if_paged(m['page_jumps']), 'turns_per_min': round(m['page_turns'] / (active_ms / 60000), 1) if paged and active_ms else None,
        'settled_turns': if_paged(m['settled_turns']), 'settled_backward': if_paged(m['settled_backward']), 'page_revisits': if_paged(m['page_revisits']),
        'section_jumps': m['section_jumps'], 'section_jumps_back': m['section_jumps_back'], 'section_jumps_ahead': m['section_jumps_ahead'],
        'sections_jumped_to': len(jump_to),
        'most_jumped_section': (pi['sections'].get(top_jump[0], {}).get('title') or top_jump[0]) if top_jump else None,
        'most_jumped_section_n': top_jump[1] if top_jump else 0,
        'median_page_s': _med([v / 1000 for v in nonzero]), 'scroll_px': round(m['scroll_px']), 'wheel_px': round(m['wheel_px']),
        'passages_total': len(pi['blocks']), 'passages_read': len(read_count),
        'passage_moves': m['passage_moves'], 'passage_back': m['passage_back'], 'within_page_moves': m['within_page_moves'],
        'passage_rereads': m['passage_rereads'], 'passages_reread': len(reread_count),
        'median_passage_s': _med([v / 1000 for v in dwell_block.values() if v > 0]),
        'top_section': top['title'] if top else None,
        'zoom_ops_page': m['zoom_ops_page'], 'zoom_magnitude_page': round(m['zoom_magnitude_page'], 2),
        'nav_button': m['via_button'], 'nav_key': m['via_key'], 'nav_wheel': m['via_wheel'], 'nav_swipe': m['via_swipe'],
        'nav_search': m['via_search'], 'nav_marks': m['via_marks'], 'searches': m['searches'], 'ref_clicks': m['ref_clicks'],
        'figures_total': n_visual, 'figures_seen': sum(1 for f in figures if f['visits'] or f['viewer_opens'] or f['focus_ms'] or f['view_ms']),
        'figure_revisits': if_paged(sum(f['revisits'] for f in figures)),
        **_top_figure(figures, names, 'viewer_opens', 'most_enlarged'),
        **_top_figure(figures, names, 'focus_returns', 'most_returned'),
        **_top_figure(figures, names, 'mentioned_moves', 'most_crossref'),
        'text_to_figure': if_paged(m['text_to_figure']), 'figure_to_text': if_paged(m['figure_to_text']),
        'crossref_pairs': if_paged(len(crossrefs)), 'crossref_returns': if_paged(sum(c['returns'] for c in crossrefs)),
        'figure_screen_s': if_paged(round(sum(f['screen_ms'] for f in figures) / 1000, 1)),
        'figure_enlarged_s': round(sum(f['viewer_ms'] for f in figures) / 1000, 1),
        'figure_viewer_opens': m['figure_viewer_opens'], 'zoom_ops_figure': m['zoom_ops_figure'],
        'zoom_magnitude_figure': round(m['zoom_magnitude_figure'], 2),
        'figures_enlarged': sum(1 for f in figures if f['viewer_opens']),
        'figure_returns': sum(f['focus_returns'] for f in figures),
        'figure_focus_s': round(sum(f['focus_ms'] for f in figures) / 1000, 1),
        'moves_per_min': round(m['moves'] / (active_ms / 60000), 1) if active_ms else None,
        'tables_total': len(tables), 'tables_enlarged': sum(1 for t in tables if t['viewer_opens']),
        'table_viewer_opens': m['table_viewer_opens'],
        'table_enlarged_s': round(sum(t['viewer_ms'] for t in tables) / 1000, 1), 'zoom_ops_table': m['zoom_ops_table'],
        'zoom_magnitude_table': round(m['zoom_magnitude_table'], 2),
        'repeated_crossrefs': len(cross_passage), 'repeated_crossref_moves': sum(c['moves'] for c in cross_passage),
        'sittings': len(sittings), 'days': len(days), 'same_day': len(days) <= 1,
        'active_min': round(active_ms / 60000, 1), 'sittings_min': round(sum(s['end'] - s['start'] for s in sittings) / 60000, 1),
        'span_h': round((sittings[-1]['end'] - sittings[0]['start']) / 3600000, 1) if sittings else 0,
        'breaks': len(breaks), 'break_total_min': round(sum(breaks) / 60000, 1), 'median_break_min': _med([x / 60000 for x in breaks]),
        'pauses': len(pauses), 'pause_total_min': round(sum(x['ms'] for x in pauses) / 60000, 1),
        'median_resumption_s': _med([r['latency_ms'] / 1000 for r in resumptions]),
        'resumptions_with_lookback': sum(1 for r in resumptions if r['went_back_60s']),
        'last_page': last_page, 'finished': finished, 'annotations': len(annotations or []),
        'page_sequence': ' '.join(str(v['page']) for v in settled),
        'moves': m['moves'], 'moves_next': m['moves_next'], 'moves_skip_ahead': m['moves_skip_ahead'], 'moves_back': m['moves_back'],
        'section_changes': m['section_changes'], 'moves_to_figure': m['moves_to_figure'], 'moves_to_text': m['moves_to_text'],
        'moves_figure_to_figure': m['moves_figure_to_figure'], 'figure_caption_switches': m['figure_caption_switches'],
        'moves_to_figure_mentioned': m['moves_to_figure_mentioned'], 'moves_to_text_mentioned': m['moves_to_text_mentioned'],
        'traversal': traversal_text(moves),
        'screens': len(S['screens']), 'screen_moves': S['moves'], 'screen_moves_back': S['back'],
        'screen_moves_per_min': round(S['moves'] / (active_ms / 60000), 1) if active_ms else None, 'passages_seen': len(S['seen']),
        'go_backs': len(S['go_backs']), 'go_back_s': round(sum(g['ms'] for g in S['go_backs']) / 1000, 1),
        'go_backs_returned': sum(1 for g in S['go_backs'] if g['returned']),
        'go_backs_to_figure': sum(1 for g in S['go_backs'] if g['figures']),
        'figures_gone_back_to': sum(1 for f in figures if f['go_backs']), 'repeated_figure_go_backs': sum(1 for f in figures if f['go_backs'] >= 2),
        'figure_view_s': round(sum(f['view_ms'] for f in figures) / 1000, 1), 'figure_view_returns': sum(f['view_returns'] for f in figures),
        **_order_summary(SO), 'avg_sitting_min': round(active_ms / len(sittings) / 60000, 1) if sittings else None,
        'figure_zoom_ins': m['zoom_in_figure'], 'table_zoom_ins': m['zoom_in_table'],
        'figure_enlarge_zoom': m['figure_viewer_opens'] + m['zoom_in_figure'], 'table_enlarge_zoom': m['table_viewer_opens'] + m['zoom_in_table'],
    }
    episodes = sorted(crossrefs + [dict(c) for c in cross_passage] + [dict(g) for g in S['go_backs']] + lbs + rereads + brks + long_pauses, key=lambda e: e.get('start') or 0)
    for i, e in enumerate(episodes):
        e['id'] = f'E{i + 1}'

    def pick(v, keys):
        return {k: v.get(k) for k in keys}

    return {
        'params': p, 'summary': summary,
        'dwell': {'page': {k: round(v) for k, v in dwell_page.items()},
                  'block': {k: round(v) for k, v in dwell_block.items()},
                  'section': {x['section']: x['active_ms'] for x in sections}},
        'pages': [{'page': pg, 'range': on(pg)['range'], 'figures': on(pg)['figures'], 'active_ms': round(dwell_page[pg])}
                  for pg in sorted(info)],
        'figures': figures, 'tables': tables, 'passages': passages, 'sections': sections,
        'cross_references': [dict(c) for c in cross_passage],
        'passage_visits': [pick(v, ['block', 'start', 'end', 'active_ms', 'method']) for v in psettled],
        'sittings': [pick(s, ['n', 'session', 'start', 'end', 'date', 'first_page', 'last_page', 'turns', 'active_ms',
                              'end_reason', 'break_before_ms']) for s in sittings],
        'visits': [pick(v, ['page', 'start', 'end', 'active_ms', 'method', 'session']) for v in visits],
        'settled': [pick(v, ['page', 'start', 'end', 'active_ms', 'method']) for v in settled],
        'pauses': pauses, 'resumptions': resumptions, 'zooms': zooms, 'episodes': episodes, 'moves': moves, 'jumps': jumps,
        'screens': [pick(s, ['start', 'end', 'active_ms', 'sitting', 'y', 'h', 'top', 'section', 'units', 'figures', 'tables']) for s in S['screens']],
        'go_backs': [dict(g) for g in S['go_backs']],
        'section_runs': SO['runs'], 'section_moves': SO['changes'],
    }
