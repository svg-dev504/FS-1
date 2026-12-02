"""Make a reader bundle (.zip) from any PDF with docling, for papers that are
not on arXiv. Run it on a machine that has docling (the main project venv),
then upload the zip on the dashboard's Papers tab.

    ..\\venv\\Scripts\\python.exe scripts\\import_pdf.py paper.pdf --id short-id [--out bundles]

What it does
  * docling lays the PDF out into items in reading order: headings,
    paragraphs, list items, formulas, pictures, tables, captions.
  * Paragraphs become blocks; consecutive list items join one block; a formula
    joins the paragraph before it; page headers/footers are dropped; every
    item after a "References"/"Bibliography" heading becomes one block.
  * Pictures become figure blocks (cropped image + caption); tables become
    table blocks (docling's HTML table + its caption).
  * "Figure 3", "Fig. 3", "Table 2" in the text become links to the block
    whose caption carries that number, so the analysis knows which figures a
    paragraph cites, as with arXiv papers.

Code checks before writing: unique ids, every figure has an image, every
in-text link points at an existing block. Problems are printed; figures
without an image are kept but reported. Always open the paper in the
dashboard preview before assigning it.
"""

import argparse
import html
import io
import json
import re
import sys
import zipfile
from pathlib import Path

CAPTION_NUM = re.compile(r'^\s*(fig\.?|figure|table|tab\.?|algorithm|alg\.?)\s*([0-9]+|[A-Z]\.?[0-9]+)', re.I)
TEXT_REF = re.compile(r'\b(Fig(?:ure)?s?\.?|Tables?|Tab\.|Algorithms?|Alg\.)(\s*)(\d+)', re.I)
SECTION_NUM = re.compile(r'^\s*((?:[A-Z]|\d+)(?:\.\d+)*)\.?\s+\S')
REFS_HEAD = re.compile(r'^\s*(\d+\.?\s*)?(references|bibliography|literature cited)\s*$', re.I)


def kind_of(word):
    w = word.lower()
    if w.startswith('fig'):
        return 'figure'
    if w.startswith('tab'):
        return 'table'
    return 'algorithm'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pdf')
    ap.add_argument('--id', required=True, help='short paper id, letters/digits/-/.')
    ap.add_argument('--title', default=None)
    ap.add_argument('--out', default='bundles')
    args = ap.parse_args()

    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption
    from docling_core.types.doc import DocItemLabel, PictureItem, TableItem

    opts = PdfPipelineOptions()
    opts.generate_picture_images = True
    opts.images_scale = 2.0
    conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    doc = conv.convert(args.pdf).document

    blocks, sections, assets = [], [], {}
    current_section = None
    in_refs = False
    title = args.title
    ref_items = []
    caption_ids = set()

    def add_section(text):
        nonlocal current_section
        m = SECTION_NUM.match(text)
        level = (m.group(1).count('.') + 1) if m else 1
        sid = f's{len(sections) + 1}'
        parent = None
        for s in reversed(sections):
            if s['level'] < level:
                parent = s['id']
                break
        sections.append({'id': sid, 'title': text, 'level': level, 'parent': parent,
                         'category': guess_category(text), 'first_block': None})
        current_section = sid

    def add_block(btype, body_html, text, label=None, caption=None):
        if current_section is None:
            add_section('Front matter')
        bid = f'b{len(blocks) + 1:04d}'
        blocks.append({'id': bid, 'type': btype, 'section': current_section, 'label': label, 'html': body_html,
                       'text': text, 'caption': caption, 'words': len(text.split()), 'refs': []})
        sec = next(s for s in sections if s['id'] == current_section)
        if sec['first_block'] is None:
            sec['first_block'] = bid
        return blocks[-1]

    for item, _level in doc.iterate_items():
        label = getattr(item, 'label', None)
        if label in (DocItemLabel.PAGE_HEADER, DocItemLabel.PAGE_FOOTER):
            continue
        if id(item) in caption_ids or label == DocItemLabel.CAPTION:
            continue    # captions travel with their picture or table
        text = (getattr(item, 'text', '') or '').strip()
        if label == DocItemLabel.TITLE and not title:
            title = text
            continue
        if label == DocItemLabel.SECTION_HEADER:
            # docling often tags the paper title as the first heading
            if not title and not blocks and not sections and not SECTION_NUM.match(text) and                     not re.match(r'^abstract', text, re.I):
                title = text
                continue
            if REFS_HEAD.match(text):
                in_refs = True
                add_section('References')
                sections[-1]['category'] = 'references'
                continue
            if in_refs and not re.match(r'^(appendix|[A-Z]\s)', text, re.I):
                ref_items.append(text)
                continue
            in_refs = False
            add_section(text)
            continue
        if in_refs and not isinstance(item, (PictureItem, TableItem)):
            if text:
                ref_items.append(text)
            continue
        if isinstance(item, PictureItem):
            cap = item.caption_text(doc) or ''
            for c in getattr(item, 'captions', []) or []:
                caption_ids.add(id(c.resolve(doc)))
            img = item.get_image(doc)
            name = None
            if img is not None:
                name = f'fig{len(assets) + 1}.png'
                buf = io.BytesIO()
                img.save(buf, format='PNG')
                assets[name] = buf.getvalue()
            lab = caption_label(cap)
            body = '<figure class="ltx_figure">' + (f'<img src="assets/{name}" alt="figure">' if name else '') + \
                   (f'<figcaption>{html.escape(cap)}</figcaption>' if cap else '') + '</figure>'
            add_block('figure', body, cap, lab, cap)
            continue
        if isinstance(item, TableItem):
            cap = item.caption_text(doc) or ''
            for c in getattr(item, 'captions', []) or []:
                caption_ids.add(id(c.resolve(doc)))
            try:
                table_html = item.export_to_html(doc=doc, add_caption=False)
            except TypeError:
                table_html = item.export_to_html(doc)
            lab = caption_label(cap)
            body = '<figure class="ltx_table docling-table">' + \
                   (f'<figcaption>{html.escape(cap)}</figcaption>' if cap else '') + table_html + '</figure>'
            add_block('table', body, cap + ' ' + re.sub('<[^>]+>', ' ', table_html), lab, cap)
            continue
        if not text:
            continue
        if label == DocItemLabel.FORMULA and blocks and blocks[-1]['type'] == 'paragraph':
            blocks[-1]['html'] = blocks[-1]['html'][:-6] + f'<div class="eq">{html.escape(text)}</div></div>'
            blocks[-1]['text'] += ' ' + text
            continue
        if label == DocItemLabel.LIST_ITEM and blocks and blocks[-1].get('_list'):
            blocks[-1]['html'] = blocks[-1]['html'].replace('</ul></div>', f'<li>{html.escape(text)}</li></ul></div>')
            blocks[-1]['text'] += ' ' + text
            blocks[-1]['words'] = len(blocks[-1]['text'].split())
            continue
        if label == DocItemLabel.LIST_ITEM:
            b = add_block('paragraph', f'<div class="ltx_para"><ul><li>{html.escape(text)}</li></ul></div>', text)
            b['_list'] = True
            continue
        add_block('paragraph', f'<div class="ltx_para"><p class="ltx_p">{html.escape(text)}</p></div>', text)

    if ref_items:
        if not any(s['title'] == 'References' for s in sections):
            add_section('References')
        current_section = next(s['id'] for s in sections if s['title'] == 'References')
        add_block('references', '<ul class="ltx_biblist">' + ''.join(
            f'<li class="ltx_bibitem">{html.escape(t)}</li>' for t in ref_items) + '</ul>', ' '.join(ref_items))

    link_references(blocks)
    for b in blocks:
        b.pop('_list', None)
    for s in sections:
        s['n_blocks'] = sum(1 for b in blocks if b['section'] == s['id'])
    sections = [s for s in sections if s['n_blocks']]

    problems = check(blocks, sections, assets)
    paper = {'id': args.id, 'title': title or Path(args.pdf).stem, 'source': 'pdf-docling',
             'source_ref': Path(args.pdf).name, 'sections': sections, 'blocks': blocks}
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    zpath = out / f'{args.id}.zip'
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f'{args.id}/paper.json', json.dumps(paper, ensure_ascii=False))
        for name, data in assets.items():
            zf.writestr(f'{args.id}/assets/{name}', data)
    counts = {t: sum(1 for b in blocks if b['type'] == t) for t in ('paragraph', 'figure', 'table', 'references')}
    print(f'wrote {zpath}: {len(blocks)} blocks {counts}, {len(sections)} sections, '
          f'{sum(len(b["refs"]) for b in blocks)} in-text figure/table links')
    for p in problems:
        print('CHECK:', p)
    return 0


def caption_label(caption):
    m = CAPTION_NUM.match(caption or '')
    if not m:
        return None
    return f'{kind_of(m.group(1)).capitalize()} {m.group(2).rstrip(".")}'


def link_references(blocks):
    by_label = {}
    for b in blocks:
        if b['label']:
            by_label.setdefault(b['label'].lower(), b['id'])
    for b in blocks:
        if b['type'] != 'paragraph':
            continue
        refs = []

        def repl(m):
            key = f'{kind_of(m.group(1))} {m.group(3)}'
            target = by_label.get(key)
            if not target or target == b['id']:
                return m.group(0)
            kind = kind_of(m.group(1))
            if target not in [r['target'] for r in refs]:
                refs.append({'target': target, 'kind': kind, 'anchor': key})
            return (f'<a class="ltx_ref" href="javascript:void(0)" data-target="{target}" data-kind="{kind}">'
                    f'{m.group(1)}{m.group(2)}{m.group(3)}</a>')
        b['html'] = TEXT_REF.sub(repl, b['html'])
        b['refs'] = refs


def check(blocks, sections, assets):
    problems = []
    ids = [b['id'] for b in blocks]
    if len(ids) != len(set(ids)):
        problems.append('duplicate block ids')
    for b in blocks:
        if b['type'] == 'figure' and 'src="assets/' not in b['html']:
            problems.append(f"{b['label'] or b['id']}: figure without an image")
        for name in re.findall(r'src="assets/([^"]+)"', b['html']):
            if name not in assets:
                problems.append(f"{b['id']}: missing asset {name}")
        for r in b['refs']:
            if r['target'] not in ids:
                problems.append(f"{b['id']}: link to unknown block {r['target']}")
    labels = [b['label'] for b in blocks if b['label']]
    for lab in sorted({x for x in labels if labels.count(x) > 1}):
        problems.append(f'two blocks carry the caption number "{lab}" (links go to the first)')
    if not any(b['type'] == 'figure' for b in blocks):
        problems.append('no figures found')
    return problems


CATEGORY_RULES = [
    ('abstract', r'^abstract'), ('introduction', r'introduc|overview|motivation'),
    ('related work', r'related|background|prior work|preliminar'),
    ('method', r'method|approach|model|architecture|framework|design|system|pipeline|algorithm|formulation|proposed'),
    ('data', r'dataset|data set|corpus|benchmark|data collection|annotation'),
    ('results', r'experiment|result|evaluation|ablation|analysis|study|comparison|performance|discussion'),
    ('conclusion', r'conclu|future work|limitation|summary'), ('appendix', r'appendix|supplement'),
]


def guess_category(title):
    t = re.sub(r'^[\d.\s]+', '', (title or '').lower())
    for name, pattern in CATEGORY_RULES:
        if re.search(pattern, t):
            return name
    return 'other'


if __name__ == '__main__':
    sys.exit(main())
