"""Reading-pattern agent (optional, on demand only).

Code computes every measure and finds every episode (analytics.py); the model
is asked only for what code cannot do: to characterise the pattern in words
and to pick and phrase interview probes. Code then checks every id the model
cites against the input and asks once more, with the problems listed, if any
are wrong; the better answer is kept and its remaining problems recorded.
"""

import json
import time

import requests

from . import config

PROMPT_PATH = config.PROMPTS_DIR / 'reading_pattern.txt'
API = 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent'
MAX_TRACE = 600


class AgentUnavailable(RuntimeError):
    pass


def build_input(result, paper, annotations, overrides):
    t0 = result['visits'][0]['start'] if result['visits'] else 0
    trace = [{'block': v['block'], 'index': v['index'], 'kind': v['kind'],
              'min': round((v['start'] - t0) / 60000, 2), 'active_s': round(v['active_ms'] / 1000, 1)}
             for v in result['settled']][:MAX_TRACE]
    wanted = {v['block'] for v in trace}
    for e in result['episodes']:
        for key in ('figure', 'from', 'to', 'block'):
            if e.get(key):
                wanted.add(e[key])
        wanted.update(e.get('text_blocks', []))
    wanted.update(a['block_id'] for a in annotations)
    blocks = [{'id': b['id'], 'index': i, 'type': b['type'], 'label': b.get('label'),
               'section': b['section'], 'preview': (b.get('caption') or b.get('text') or '')[:140]}
              for i, b in enumerate(paper['blocks']) if b['id'] in wanted]
    episodes = []
    for e in result['episodes']:
        e = dict(e)
        for key in ('start', 'end'):
            if e.get(key) is not None:
                e[key + '_min'] = round((e.pop(key) - t0) / 60000, 2)
        if 'ms' in e:
            e['seconds'] = round(e.pop('ms') / 1000)
        episodes.append(e)
    return {
        'metrics': result['summary'],
        'sections': [{'id': s['id'], 'title': s['title'], 'category': overrides.get(s['id'], s['category'])}
                     for s in paper['sections']],
        'blocks': blocks,
        'trace': trace,
        'episodes': episodes,
        'figures': result['figures'],
        'annotations': [{'block': a['block_id'], 'kind': a['kind'], 'label_id': a['label_id'],
                         'custom_label': a['custom_label'], 'note': a['note']} for a in annotations],
    }


def check(note, payload):
    """Every id the model cites must exist in what it was given."""
    problems = []
    if not isinstance(note, dict):
        return ['the answer is not a JSON object']
    required = ('pattern_summary', 'traits', 'text_figure_behaviour', 'possible_difficulties',
                'interview_probes', 'caveats')
    for key in required:
        if key not in note:
            problems.append(f'missing key "{key}"')
    episodes = {e['id'] for e in payload['episodes']}
    blocks = {b['id'] for b in payload['blocks']}
    metrics = set(payload['metrics'])

    def ids(items, key, valid, where):
        for item in items or []:
            values = item.get(key)
            values = [values] if isinstance(values, str) else (values or [])
            for v in values:
                if v not in valid:
                    problems.append(f'{where}: "{v}" is not a {key[:-1] if key.endswith("s") else key} in the input')
    ids(note.get('traits'), 'episode_ids', episodes, 'traits')
    ids(note.get('traits'), 'block_ids', blocks, 'traits')
    ids(note.get('traits'), 'metrics', metrics, 'traits')
    ids(note.get('possible_difficulties'), 'episode_ids', episodes, 'possible_difficulties')
    ids(note.get('possible_difficulties'), 'block_ids', blocks, 'possible_difficulties')
    ids(note.get('interview_probes'), 'episode_id', episodes, 'interview_probes')
    ids(note.get('interview_probes'), 'block_ids', blocks, 'interview_probes')
    return problems


def _call(model, prompt, payload, extra=''):
    if not config.GEMINI_API_KEY:
        raise AgentUnavailable('GEMINI_API_KEY is not set on the server.')
    body = {
        'contents': [{'role': 'user', 'parts': [{'text': prompt + extra + '\n\nINPUT:\n' +
                                                 json.dumps(payload, ensure_ascii=False)}]}],
        'generationConfig': {'responseMimeType': 'application/json', 'temperature': 0.2},
    }
    response = requests.post(API.format(model=model), json=body, timeout=300,
                             headers={'x-goog-api-key': config.GEMINI_API_KEY})
    if response.status_code != 200:
        raise AgentUnavailable(f'{model}: HTTP {response.status_code}')
    data = response.json()
    text = ''.join(p.get('text', '') for p in data['candidates'][0]['content']['parts'])
    return json.loads(text)


def ask(prompt, payload, extra=''):
    errors = []
    for model in config.AGENT_MODELS:
        try:
            return model, _call(model, prompt, payload, extra)
        except (AgentUnavailable, requests.RequestException, KeyError, IndexError, ValueError) as exc:
            errors.append(str(exc))
            time.sleep(1)
    raise AgentUnavailable('; '.join(errors) or 'no model configured')


def characterise(result, paper, annotations, overrides, asker=None):
    asker = asker or ask
    prompt = PROMPT_PATH.read_text(encoding='utf-8')
    payload = build_input(result, paper, annotations, overrides)
    if not payload['trace']:
        return {'status': 'skipped', 'model': '-', 'problems': ['no reading data yet'], 'note': None}
    try:
        model, note = asker(prompt, payload)
    except AgentUnavailable as exc:
        return {'status': 'failed', 'model': '-', 'problems': [str(exc)], 'note': None}
    problems = check(note, payload)
    if problems:
        extra = ('\n\nYour previous answer had these problems; fix them and answer again in full:\n- ' +
                 '\n- '.join(problems[:30]))
        try:
            model2, note2 = asker(prompt, payload, extra)
            problems2 = check(note2, payload)
            if len(problems2) < len(problems):
                model, note, problems = model2, note2, problems2
        except AgentUnavailable as exc:
            problems.append(f'retry failed: {exc}')
    return {'status': 'ok' if not problems else 'ok_with_problems', 'model': model,
            'problems': problems, 'note': note}
