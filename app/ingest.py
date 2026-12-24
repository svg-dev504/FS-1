"""Turn a paper into a *bundle*: an ordered list of reading blocks plus assets.

A block is the unit the focused reader shows one at a time: a paragraph, a
figure, a table, an algorithm, a display equation, a list, or the reference
list. Headings are not blocks; each block carries the section it sits in.
Every in-text reference (to a figure, table, equation, section or citation)
is kept as a link to the block that holds its target, so the analysis knows
which figures a paragraph *cites*.

Bundle layout (data/papers/<paper_id>/):
    paper.json   {id, title, source, source_ref, sections[], blocks[]}
    assets/      images referenced by blocks as  assets/<name>

Two sources:
  * arXiv HTML (LaTeXML), the best: real paragraphs and real reference links.
  * Any PDF through docling (scripts/import_pdf.py, run on a machine that has
    docling), which writes the same bundle format.
"""

import hashlib
import json
import re
import shutil
import zipfile
from pathlib import Path
from urllib.parse import urljoin

import requests
from bs4 import BeautifulSoup, NavigableString, Tag


HEADERS = {'User-Agent': 'Mozilla/5.0 (reading-study importer)'}
ARXIV_ID = re.compile(r'(\d{4}\.\d{4,5})(v\d+)?')

# Most specific class first: an algorithm float also carries ltx_float.
FLOAT_TYPES = {
    'ltx_float_algorithm': 'algorithm',
    'ltx_table': 'table',
    'ltx_figure': 'figure',
    'ltx_float': 'figure',
}


def float_type(classes):
    return next((t for c, t in FLOAT_TYPES.items() if c in classes), 'figure')
SECTION_CLASSES = ('ltx_section', 'ltx_subsection', 'ltx_subsubsection', 'ltx_paragraph',
                   'ltx_appendix', 'ltx_chapter', 'ltx_part')

# First guess of a section's role, from its title. The admin can change every
# one of them in the dashboard; the analysis uses whatever is stored.
CATEGORY_RULES = [
    ('abstract', r'^abstract'),
    ('introduction', r'introduc|overview|motivation'),
    ('related work', r'related|background|prior work|preliminar'),
    ('method', r'method|approach|model|architecture|framework|design|system|pipeline|'
               r'algorithm|formulation|proposed|technique'),
    ('data', r'dataset|data set|corpus|benchmark|data collection|annotation'),
    ('results', r'experiment|result|evaluation|ablation|analysis|study|comparison|performance|'
                r'discussion'),
    ('conclusion', r'conclu|future work|limitation|summary'),
    ('appendix', r'appendix|supplement'),
    ('references', r'^references|bibliograph'),
]


class ImportError_(RuntimeError):
    pass


def guess_category(title):
    t = (title or '').lower()
    t = re.sub(r'^(appendix\s+)?[\da-z]?[\d.\s]+(?=[a-z])', '', t)
    for name, pattern in CATEGORY_RULES:
        if re.search(pattern, t):
            return name
    return 'other'


def slug(text):
    s = re.sub(r'[^A-Za-z0-9.]+', '-', text).strip('-')
    return s[:60] or hashlib.sha1(text.encode()).hexdigest()[:10]


def _text(node):
    return re.sub(r'\s+', ' ', node.get_text(' ', strip=True)).strip()


def _strip_tex_annotations(soup):
    for node in soup.find_all(['annotation', 'annotation-xml']):
        node.decompose()


def fetch_arxiv_html(ref):
    match = ARXIV_ID.search(ref)
    if not match:
        raise ImportError_(f'No arXiv id in {ref!r}')
    version = match.group(1) + (match.group(2) or '')
    url = f'https://arxiv.org/html/{version}'
    response = requests.get(url, headers=HEADERS, timeout=90)
    if response.status_code != 200:
        raise ImportError_(f'arXiv returned HTTP {response.status_code} for {url}')
    # Relative image paths resolve against the final URL exactly as a browser would.
    return response.text, response.url, version


def import_arxiv(ref, out_root, paper_id=None):
    html, base_url, version = fetch_arxiv_html(ref)
    return build_from_latexml(html, base_url, paper_id or slug(version), out_root, source='arxiv', source_ref=version)


# A LaTeX length left as text, like the [1pt] of a \\[1pt] line break.
LENGTH_LEFTOVER = re.compile(r'\[-?\d*\.?\d+(?:pt|em|ex|mm|cm|bp|in)\]')

def build_from_latexml(html, base_url, paper_id, out_root, source='latexml', source_ref=None, asset_fetcher=None):
    """Write the bundle to out_root/<paper_id>/ and return the paper dict."""
    out_root = Path(out_root)
    soup = BeautifulSoup(html, 'lxml')
    base_tag = soup.find('base', href=True)
    if base_tag:
        base_url = urljoin(base_url, base_tag['href'])
    text_probe = soup.get_text(' ', strip=True)[:3000].lower()
    if 'no html for' in text_probe or 'html is not available' in text_probe:
        raise ImportError_('arXiv has no HTML build for this paper; use the PDF importer.')
    article = soup.find('article', class_='ltx_document') or soup.find('article')
    if article is None:
        raise ImportError_('No LaTeXML <article> found in the page.')
    _strip_tex_annotations(article)

    out_dir = out_root / paper_id
    tmp_dir = out_root / (paper_id + '.tmp')
    shutil.rmtree(tmp_dir, ignore_errors=True)
    (tmp_dir / 'assets').mkdir(parents=True)

    title_node = article.find(class_='ltx_title_document')
    title = _text(title_node) if title_node else paper_id

    # A LaTeX spacing length the converter left as text inside a table cell
    # (the "[1pt]" of a \\[1pt] line break): not part of the table.
    for cell in article.find_all(['td', 'th']):
        for s in cell.find_all(string=True):
            t = LENGTH_LEFTOVER.sub('', str(s))
            if t != str(s):
                s.replace_with(NavigableString(t))
    # A drawing that is only a box around text or a picture (a TikZ node: a
    # filled and/or outlined rectangle, perhaps with round corners, and one
    # foreignObject holding the content) is drawn as an HTML box instead. The
    # drawing's fixed size was set for the PDF, so its content spilled over the
    # text around it; a box grows with what is in it. A box around nothing but
    # one picture is that picture, as wide as the drawing.
    box_path = re.compile(r'^[\sMLCZmlcz\d.,-]*$')
    shape_tags = ['path', 'line', 'polyline', 'rect', 'circle', 'ellipse', 'polygon', 'text', 'image']
    for svg in article.find_all('svg'):
        fos = svg.find_all(['foreignObject', 'foreignobject'])
        if len(fos) != 1:
            continue
        fo = fos[0]
        inside = set(id(x) for x in fo.find_all(True))
        shapes = [x for x in svg.find_all(shape_tags) if id(x) not in inside]
        if len(shapes) > 2 or not all(x.name == 'path' and box_path.match(x.get('d') or '') for x in shapes):
            continue
        fill = stroke = None
        round_ = False
        for x in shapes:
            st = x.get('style') or ''
            if re.search(r'stroke:\s*none', st):
                g = x.parent.find_parent(lambda t: t.has_attr('fill')) if not x.parent.has_attr('fill') else x.parent
                fill = g.get('fill') if g else None
            elif re.search(r'fill:\s*none', st):
                g = x.parent.find_parent(lambda t: t.has_attr('stroke')) if not x.parent.has_attr('stroke') else x.parent
                stroke = g.get('stroke') if g else None
            else:
                continue
            if re.search(r'[Cc]', x.get('d') or ''):
                round_ = True
        content = fo.find(class_='ltx_foreignobject_content') or fo
        try:
            w = float(svg.get('width') or 0)
        except ValueError:
            w = 0
        imgs = content.find_all(['img', 'object', 'embed'])
        if not _text(content) and len(imgs) == 1 and not shapes:
            img = imgs[0].extract()
            if w > 0:
                img['style'] = f'width:{w:g}px;height:auto'
            elif img.has_attr('style'):
                del img['style']
            svg.replace_with(img)
            continue
        if not _text(content) and not imgs:
            continue
        size = re.search(r'font-size:\s*([\d.]+)pt', fo.get('style') or '')
        css = ['display:inline-block', 'vertical-align:top', 'box-sizing:border-box', 'max-width:100%', 'text-align:left']
        if w > 0:
            css.append(f'width:{w:g}px')
        if size:
            css.append(f'font-size:{round(float(size.group(1)) / 10, 3):g}em')
        if fill or stroke:
            css.append('padding:.5em .9em')
        if fill:
            css.append(f'background:{fill}')
        if stroke:
            css.append(f'border:1px solid {stroke}')
        if round_ and (fill or stroke):
            css.append('border-radius:10px')
        box = soup.new_tag('div')
        box['class'] = 'ltx_tikz_box'
        box['style'] = ';'.join(css)
        for c in list(content.contents):
            box.append(c.extract())
        svg.replace_with(box)
    # A picture the converter could not make (no address, marked missing) shows
    # as a broken picture: it goes. A small picture standing in a line of text
    # (an icon, at most 40 by 40) keeps its size and stays in the line.
    for x in article.find_all('img'):
        if 'ltx_missing_image' in (x.get('class') or []) or x.get('src') == '':
            x.decompose()
    for x in article.find_all(['img', 'object', 'embed']):
        try:
            iw, ih = float(x.get('width') or 0), float(x.get('height') or 0)
        except ValueError:
            continue
        if 0 < iw <= 40 and 0 < ih <= 40:
            x['style'] = f'width:{iw:g}px;height:{ih:g}px'
            x['class'] = list(x.get('class') or []) + ['ltx_icon']
    # In a table row with no words, a drawing that is one stroke and no words
    # is an underline whose label the converter lost: it goes (the row and its
    # rules stay). Drawings of several strokes, such as an arrow, are kept.
    shapes = ['path', 'line', 'polyline', 'rect', 'circle', 'ellipse', 'polygon']
    for row in article.find_all('tr'):
        if _text(row):
            continue
        for p in row.find_all('svg'):
            if not _text(p) and not p.find(['image', 'img']) and len(p.find_all(shapes)) <= 1:
                p.decompose()

    blocks, sections = [], []
    anchor_to_block = {}
    fetch = asset_fetcher or _http_asset_fetcher

    def add_section(sec_id, title_text, level, parent):
        sections.append({
            'id': sec_id, 'title': title_text, 'level': level, 'parent': parent,
            'category': guess_category(title_text), 'first_block': None,
        })

    def add_block(node, btype, section_id, label=None):
        bid = f'b{len(blocks) + 1:04d}'
        for anchored in [node] + node.find_all(id=True):
            if anchored.get('id'):
                anchor_to_block[anchored['id']] = bid
        blocks.append({'id': bid, 'type': btype, 'section': section_id, 'label': label,
                       'node': node})
        sec = next((s for s in sections if s['id'] == section_id), None)
        if sec and sec['first_block'] is None:
            sec['first_block'] = bid

    # Abstract
    abstract = article.find(class_='ltx_abstract')
    if abstract:
        add_section('abstract', 'Abstract', 1, None)
        paras = abstract.find_all(class_='ltx_p') or [abstract]
        for p in paras:
            add_block(p, 'paragraph', 'abstract')

    def is_section(tag):
        return tag.name == 'section' and any(c in SECTION_CLASSES for c in tag.get('class', []))

    def walk(children, section_id, level):
        for child in children:
            if not isinstance(child, Tag):
                continue
            classes = child.get('class', [])
            if is_section(child):
                heading = child.find(class_='ltx_title', recursive=False) or child.find(re.compile('^h[1-6]$'))
                sec_title = _text(heading) if heading else (child.get('id') or 'Section')
                sec_id = child.get('id') or f'sec{len(sections) + 1}'
                add_section(sec_id, sec_title, level + 1, section_id)
                if 'ltx_appendix' in classes:
                    sections[-1]['category'] = 'appendix'
                walk(list(child.children), sec_id, level + 1)
            elif child.name == 'section' and 'ltx_bibliography' in classes:
                sec_id = child.get('id') or 'bib'
                add_section(sec_id, 'References', 1, None)
                add_block(child.find(class_='ltx_biblist') or child, 'references', sec_id)
            elif child.name == 'figure' or 'ltx_float' in classes:
                _add_float(child, section_id)
            elif 'ltx_para' in classes:
                _split_para(child, section_id)
            elif 'ltx_title' in classes or child.name in ('h1', 'h2', 'h3', 'h4', 'h5', 'h6'):
                continue
            elif any(c in classes for c in ('ltx_equation', 'ltx_equationgroup')) or child.name == 'table':
                add_block(child, 'equation', section_id)
            elif any(c in classes for c in ('ltx_theorem', 'ltx_proof', 'ltx_itemize', 'ltx_enumerate',
                                            'ltx_listing', 'ltx_description')):
                add_block(child, 'paragraph', section_id)
            elif child.name in ('div', 'p') and _text(child):
                if child.find(class_='ltx_para'):
                    walk(list(child.children), section_id, level)
                else:
                    add_block(child, 'paragraph', section_id)

    # The converter sometimes leaves a figure with only its caption, its
    # picture just before it, uncaptioned and on its own: that picture is the
    # figure's. (Within one paragraph, or the paragraph block just before.)
    pics = ['img', 'object', 'embed']

    def _empty_figure(f):
        return (f.name == 'figure' and float_type(f.get('class', [])) == 'figure'
                and not f.find(['img', 'svg', 'object', 'embed', 'table', 'math'])
                and not f.find(class_=re.compile('ltx_tabular|ltx_listing|ltx_tikz_box')))

    def _picture_only(n):
        return not _text(n) and n.find(pics) is not None

    def _give_pictures(src, fig):
        cap = fig.find('figcaption', recursive=False)
        for pic in src.find_all(pics):
            pic.extract()
            if cap is not None:
                cap.insert_before(pic)
            else:
                fig.append(pic)

    def _add_float(f, section_id):
        last = blocks[-1] if blocks else None
        if (_empty_figure(f) and last and last['type'] == 'paragraph' and last['section'] == section_id
                and _picture_only(last['node'])):
            _give_pictures(last['node'], f)
            blocks.pop()
        tag = f.find(class_='ltx_tag')
        add_block(f, float_type(f.get('class', [])), section_id, _text(tag).rstrip(':').strip() if tag else None)

    def _only_unknown_commands(n):
        """A paragraph made only of commands the converter did not know (shown
        as \\name in red on arXiv), with no picture or formula: not the paper's."""
        if not n.find(class_='ltx_ERROR') or n.find(['img', 'svg', 'object', 'embed', 'math', 'table', 'figure']):
            return False
        copy = BeautifulSoup(str(n), 'html.parser')
        for e in copy.find_all(class_='ltx_ERROR'):
            e.decompose()
        return not _text(copy)

    def _split_para(para, section_id):
        """A LaTeXML paragraph may wrap a figure or a display equation group;
        floats become their own blocks, everything else stays one paragraph."""
        if _only_unknown_commands(para):
            return
        floats = [f for f in para.find_all('figure') if not f.find_parent('figure')]
        if not floats:
            add_block(para, 'paragraph', section_id)
            return
        for f in floats:
            f.extract()
        empty = [f for f in floats if _empty_figure(f)]
        if len(empty) == 1 and _picture_only(para):
            _give_pictures(para, empty[0])
        if _text(para):
            add_block(para, 'paragraph', section_id)
        for f in floats:
            _add_float(f, section_id)

    skip = ('ltx_abstract', 'ltx_authors', 'ltx_title_document', 'ltx_classification',
            'ltx_keywords', 'ltx_dates', 'ltx_note')
    # Anything before the paper's title is cover-page material (a report
    # template's logos and links, often unconverted commands), not the paper.
    top = [c for c in article.children if isinstance(c, Tag)]
    if title_node is not None and title_node.parent is article:
        top = top[next(i for i, c in enumerate(top) if c is title_node):]
    top = [c for c in top if not any(k in (c.get('class') or []) for k in skip)]
    walk(top, None, 0)

    # Second pass: references, assets, HTML.
    out_blocks = []
    missing_assets = []
    for index, b in enumerate(blocks):
        node = b['node']
        refs = []
        for a in node.find_all('a', href=True):
            href = a['href']
            if not href.startswith('#'):
                if href.startswith('http'):
                    a['target'] = '_blank'
                    a['rel'] = 'noopener'
                continue
            anchor = href[1:]
            target = anchor_to_block.get(anchor)
            classes = a.get('class', [])
            kind = _ref_kind(anchor, a)
            if target and target != b['id']:
                refs.append({'target': target, 'kind': kind, 'anchor': anchor})
                a['data-target'] = target
                a['data-kind'] = kind
            a['href'] = 'javascript:void(0)'
            if 'ltx_ref' not in classes:
                a['class'] = classes + ['ltx_ref']
        # LaTeXML embeds SVG figures as <object>/<embed>; show them as images
        # (an SVG inside <img> cannot run scripts).
        for obj in node.find_all(['object', 'embed']):
            src = obj.get('data') or obj.get('src')
            if src:
                img = soup.new_tag('img', src=src, alt=obj.get('alt', 'figure'))
                if obj.get('class'):
                    img['class'] = obj['class']
                if obj.get('style'):
                    img['style'] = obj['style']
                obj.replace_with(img)
        # A figure that uses one picture file more than once shows different
        # parts of it (LaTeX cuts and turns them); arXiv's page cannot cut them
        # out and shows the whole picture in each place. Its pictures are left
        # out, the caption kept, and the dashboard asks for a picture of it.
        cut_up = False
        if b['type'] == 'figure':
            seen = set()
            for img in node.find_all('img'):
                src = img.get('src')
                if not src or 'ltx_icon' in (img.get('class') or []):
                    continue
                if src in seen:
                    cut_up = True
                seen.add(src)
            if cut_up:
                for c in list(node.find_all(True, recursive=False)):
                    if c.name != 'figcaption':
                        c.decompose()
                for c in list(node.find_all(string=True, recursive=False)):
                    c.extract()
        for img in node.find_all('img'):
            src = img.get('src')
            if not src or src.startswith('data:'):
                continue
            url = urljoin(base_url, src)
            name = fetch(url, tmp_dir / 'assets')
            if name:
                img['src'] = f'assets/{name}'
            else:
                missing_assets.append(url)
            img['loading'] = 'lazy'
            # In a grid of pictures (a table) each keeps the width the paper
            # gives it, so the grid looks as printed; the reader shrinks a grid
            # too wide.
            try:
                sw = float(img.get('width') or 0)
            except ValueError:
                sw = 0
            st = (img.get('style') or '').strip().rstrip(';')
            if sw > 0 and img.find_parent(class_='ltx_tabular') and not re.search(r'(^|[;\s])width:', st):
                img['style'] = (st + ';' if st else '') + f'width:{sw:g}px'
            img.attrs.pop('width', None)
            img.attrs.pop('height', None)
        for el in node.find_all(True):
            for attr in [k for k in el.attrs if k.startswith('on')]:
                del el[attr]
        for el in node.find_all(['script', 'style', 'iframe', 'object', 'embed']):
            el.decompose()
        if cut_up:
            missing_assets.append(f"{b.get('label') or b['id']}: shows parts of one picture, which arXiv’s web page cannot cut out")
        elif b['type'] == 'figure' and not node.find(['img', 'svg', 'table', 'math']) and                 not node.find(class_=re.compile('ltx_tabular|ltx_listing|ltx_tikz_box')):
            missing_assets.append(f"{b.get('label') or b['id']}: no image in the source HTML")
        # The float's own caption (a direct child), not the first sub-figure's.
        caption = node.find('figcaption', recursive=False) if b['type'] in ('figure', 'table', 'algorithm') else None
        out_blocks.append({
            'id': b['id'],
            'index': index,
            'type': b['type'],
            'section': b['section'],
            'label': b['label'],
            'html': str(node),
            'text': _text(node)[:20000],
            'caption': _text(caption) if caption else None,
            'words': len(_text(node).split()),
            'refs': _dedupe_refs(refs),
        })

    if not out_blocks:
        raise ImportError_('No readable blocks found.')
    by_id = {s['id']: s for s in sections}
    for s in sections:
        s['n_blocks'] = sum(1 for b in out_blocks if b['section'] == s['id'])
        parent = by_id.get(s['parent'])
        if s['category'] == 'other' and parent:
            s['category'] = parent['category']
    sections = [s for s in sections if s['n_blocks'] or any(t['parent'] == s['id'] for t in sections)]
    paper = {
        'id': paper_id, 'title': title, 'source': source, 'source_ref': source_ref,
        'sections': sections, 'blocks': out_blocks, 'missing_assets': missing_assets,
    }
    (tmp_dir / 'paper.json').write_text(json.dumps(paper, ensure_ascii=False), encoding='utf-8')
    shutil.rmtree(out_dir, ignore_errors=True)
    tmp_dir.rename(out_dir)
    return paper


def _ref_kind(anchor, a):
    if anchor.startswith('bib'):
        return 'citation'
    tail = anchor.split('.')[-1] if '.' in anchor else anchor
    if re.match(r'^F\d', tail):
        return 'figure'
    if re.match(r'^T\d', tail):
        return 'table'
    if re.match(r'^E\d|^Ex\d', tail):
        return 'equation'
    if re.match(r'^(alg|A\d+\.alg)', tail, re.I) or 'algorithm' in _text(a).lower():
        return 'algorithm'
    if re.match(r'^(S|SS|A)\d', tail) or re.match(r'^(S|A)\d', anchor):
        return 'section'
    return 'other'


def _dedupe_refs(refs):
    seen, out = set(), []
    for r in refs:
        key = (r['target'], r['kind'])
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def _http_asset_fetcher(url, assets_dir):
    try:
        response = requests.get(url, headers=HEADERS, timeout=60)
    except requests.RequestException:
        return None
    if response.status_code != 200:
        return None
    ext = Path(url.split('?')[0]).suffix.lower() or '.png'
    if ext not in ('.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'):
        ext = '.png'
    name = hashlib.sha1(url.encode()).hexdigest()[:16] + ext
    (assets_dir / name).write_bytes(response.content)
    return name


def write_zip(paper_dir, zip_path):
    """Zip a bundle folder as <id>/paper.json + <id>/assets/* (what the dashboard uploads)."""
    paper_dir, zip_path = Path(paper_dir), Path(zip_path)
    paper = json.loads((paper_dir / 'paper.json').read_text(encoding='utf-8'))
    validate_bundle(paper, {f.name for f in (paper_dir / 'assets').glob('*')})
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as zf:
        zf.write(paper_dir / 'paper.json', f'{paper["id"]}/paper.json')
        for f in sorted((paper_dir / 'assets').glob('*')):
            zf.write(f, f'{paper["id"]}/assets/{f.name}')
    return zip_path


def validate_bundle(paper, asset_names=None):
    """Code checks on a bundle from any source before it is used (the dashboard
    repeats them in web/js/data.js validateBundle)."""
    problems = []
    blocks = paper.get('blocks') or []
    if not blocks:
        problems.append('no blocks')
    ids = [b.get('id') for b in blocks]
    if len(set(ids)) != len(ids):
        problems.append('duplicate block ids')
    section_ids = {s.get('id') for s in paper.get('sections', [])}
    for b in blocks:
        for key in ('id', 'type', 'html'):
            if key not in b:
                problems.append(f'block missing {key}')
                break
        if b.get('section') and b['section'] not in section_ids:
            problems.append(f"block {b.get('id')} names unknown section {b['section']}")
        for r in b.get('refs', []):
            if r.get('target') not in ids:
                problems.append(f"block {b.get('id')} refers to unknown block {r.get('target')}")
        if asset_names is not None:
            for name in re.findall(r'src="assets/([^"]+)"', b.get('html', '')):
                if name not in asset_names:
                    problems.append(f"block {b.get('id')} uses missing image {name}")
    if problems:
        raise ImportError_('Bundle failed checks: ' + '; '.join(problems[:10]))
