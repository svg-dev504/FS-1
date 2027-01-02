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

import copy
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
    'ltx_algorithm': 'algorithm',          # algorithm2e's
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

# A file too small to hold a picture (arXiv sometimes serves a picture as its
# first few bytes only; a PNG is at least 67 bytes): the fetcher answers
# EMPTY_PICTURE, the picture is left out and the figure asks for one.
MIN_PICTURE_BYTES = 64
EMPTY_PICTURE = object()
# The text's width the converter sets boxes against when the paper gives no
# other (LaTeX's article class at 10 pt), in points.
TEXT_WIDTH_PT = 345
TEXT_FIGURE_CHARS = 100
OTHER_SIGNS = [(0x1D00, 0x1FFF), (0x2000, 0x2BFF), (0x2C60, 0x2C7F), (0xA720, 0xA7FF), (0xAB30, 0xAB6F), (0xE000, 0xF8FF),
               (0xFB00, 0xFB06), (0xFE00, 0xFE0F), (0x1D400, 0x1D7FF), (0x1F000, 0x1FAFF)]
_CONTENT_TAGS = ['img', 'svg', 'object', 'embed', 'table', 'math']
_CONTENT_CLASS = re.compile('ltx_tabular|ltx_listing|ltx_tikz_box')


def _has_content(f):
    """A float holds something besides its captions (whose formulas do not count)."""
    for x in f.find_all(True):
        classes = x.get('class') or []
        if isinstance(classes, str):        # a class set as one string by a rebuild
            classes = classes.split()
        if (x.name in _CONTENT_TAGS or any(_CONTENT_CLASS.search(c) for c in classes)) \
                and x.find_parent('figcaption') is None:
            return True
    # a box of text (typed lines, a worked example) is content too
    c = copy.copy(f)
    for x in c.find_all('figcaption'):
        x.decompose()
    return len(re.sub(r'\s+', ' ', c.get_text()).strip()) >= TEXT_FIGURE_CHARS


def _other_script(ch):
    """A character of a script other than Latin or Greek (Hebrew onwards),
    less the blocks of further Latin and Greek letters, punctuation, symbols,
    private signs, mathematical letters and emoji (OTHER_SIGNS)."""
    c = ord(ch) if ch else 0
    return c >= 0x590 and not any(a <= c <= z for a, z in OTHER_SIGNS)


def _pt_width(n):
    m = re.search(r'(?:^|;)\s*width:\s*([\d.]+)pt', n.get('style') or '') if isinstance(n, Tag) else None
    return float(m.group(1)) if m else 0.0

# algpseudocode commands the converter may not know (web/js/arxiv.js ALG_LINE).
ALG_LINE = {
    'State': {}, 'Statex': {'plain': True}, 'Require': {'plain': True, 'pre': 'Require:'}, 'Ensure': {'plain': True, 'pre': 'Ensure:'},
    'Input': {'plain': True, 'pre': 'Input:'}, 'Output': {'plain': True, 'pre': 'Output:'},
    'For': {'pre': 'for', 'post': 'do', 'open': True}, 'ForAll': {'pre': 'for all', 'post': 'do', 'open': True},
    'While': {'pre': 'while', 'post': 'do', 'open': True},
    'If': {'pre': 'if', 'post': 'then', 'open': True}, 'ElsIf': {'pre': 'else if', 'post': 'then', 'close': True, 'open': True},
    'Else': {'pre': 'else', 'close': True, 'open': True},
    'Repeat': {'pre': 'repeat', 'open': True}, 'Until': {'pre': 'until', 'close': True}, 'Loop': {'pre': 'loop', 'open': True},
    'Procedure': {'pre': 'procedure', 'open': True}, 'Function': {'pre': 'function', 'open': True},
    'EndFor': {'pre': 'end for', 'close': True}, 'EndWhile': {'pre': 'end while', 'close': True}, 'EndIf': {'pre': 'end if', 'close': True},
    'EndLoop': {'pre': 'end loop', 'close': True}, 'EndProcedure': {'pre': 'end procedure', 'close': True},
    'EndFunction': {'pre': 'end function', 'close': True},
}
ALG_INLINE = {'Return': 'return', 'Call': 'call'}
SPAN_PARTS = [('ltx_thead', 'thead'), ('ltx_tbody', 'tbody'), ('ltx_tfoot', 'tfoot'), ('ltx_tr', 'tr'), ('ltx_td', 'td')]


def _rebuild_structures(soup, article):
    """What the converter wrote in a form a browser cannot lay out, rebuilt
    (web/js/arxiv.js does the same): tables written with spans, floats of
    several captioned boxes, and algorithms in commands it did not know."""
    # A line that begins with a bare "=" before a word in bold is led by a
    # symbol (an icon) the converter could not draw: the "=" goes.
    for p in article.find_all(class_='ltx_p'):
        first = p.contents[0] if p.contents else None
        nxt = first.next_sibling if first is not None else None
        if isinstance(first, NavigableString) and first.strip() == '=' and isinstance(nxt, Tag) \
                and 'ltx_font_bold' in (nxt.get('class') or []):
            first.extract()
    # A command the converter did not know, written just before words in
    # another script (a command choosing that script's font): it goes.
    def next_char(n):
        for x in [n] + list(n.parents):
            if x is article:
                break
            for sib in x.next_siblings:
                t = (sib.get_text() if isinstance(sib, Tag) else str(sib)).strip()
                if t:
                    return t[0]
        return ''
    for e in article.find_all(class_='ltx_ERROR'):
        if re.fullmatch(r'\\[A-Za-z]+', _text(e)) and _other_script(next_char(e)):
            e.decompose()
    def un_paragraph(n):
        # a paragraph cannot hold a table or a figure: paragraphs around one become blocks
        for p in list(n.parents):
            if p is article:
                break
            if p.name == 'p':
                p.name = 'div'

    # Tables written with spans become real tables, with their spans over
    # several columns or rows (only class names there) as attributes.
    tables = article.find_all('span', class_='ltx_tabular')
    for t in reversed(tables):
        for c, name in SPAN_PARTS:
            for part in t.find_all('span', class_=c):
                if part.find_parent(class_='ltx_tabular') is not t:
                    continue
                part.name = name
                if name == 'td':
                    joined = ' '.join(part.get('class') or [])
                    col = re.search(r'ltx_colspan_(\d+)', joined)
                    row = re.search(r'ltx_rowspan_(\d+)', joined)
                    if col:
                        part['colspan'] = col.group(1)
                    if row:
                        part['rowspan'] = row.group(1)
        t.name = 'table'
        un_paragraph(t)

    # A float with no caption of its own whose parts each hold one numbered
    # caption is that many figures or tables.
    def numbered(n):
        return [c for c in n.find_all('figcaption') if c.find(class_='ltx_tag')]

    def own_caption(n):
        return any(c.name == 'figcaption' for c in n.find_all(True, recursive=False))

    for f in [x for x in article.find_all('figure') if not x.find_parent('figure')]:
        if own_caption(f) or any(own_caption(x) for x in f.find_all('figure')):
            continue
        caps = numbered(f)
        if len(caps) < 2:
            continue
        parts = []
        for c in caps:
            p = c.parent
            while p.parent is not None and p.parent is not f and len(numbered(p.parent)) == 1:
                p = p.parent
            parts.append(p)
        if any(p is f for p in parts) or any(q is not p and (p in q.descendants or q in p.descendants) for p in parts for q in parts):
            continue
        for part, cap in zip(parts, caps):
            dup = copy.copy(part)
            cc = numbered(dup)[0]
            n = cc
            while n is not None and n is not dup:
                for s in list(n.next_siblings):
                    s.extract()
                n = n.parent
            cc.decompose()
            before = bool(_text(dup) or dup.find(['img', 'svg', 'object', 'embed', 'table']) or dup.find(class_='ltx_tabular'))
            is_table = bool(re.match(r'table', _text(cap.find(class_='ltx_tag')), re.I))
            # set on its own, a part is no longer squeezed beside the others
            wrappers = [part] + part.find_all(class_=['ltx_tikz_box', 'ltx_minipage', 'ltx_inline-block', 'ltx_logical-block'])
            for e in wrappers:
                if e is not part and e.parent.find_parent(lambda t: t.name == 'table' or 'ltx_tabular' in (t.get('class') or [])):
                    continue
                st = re.sub(r'(^|;)\s*width:[^;]*', r'\1', e.get('style') or '')
                st = re.sub(r';;+', ';', st).strip(';')
                pic = any('ltx_icon' not in (i.get('class') or []) for i in e.find_all('img')) \
                    and not e.find('table') and not e.find(class_='ltx_tabular')
                out = (st + ';' if st else '') + 'width:100%' if pic else st
                if out:
                    e['style'] = out
                elif e.has_attr('style'):
                    del e['style']
            fig = soup.new_tag('figure')
            fig['class'] = ['ltx_table' if is_table else 'ltx_figure', 'ltx_centering']
            part.replace_with(fig)
            fig.append(part)
            cap.extract()
            if before:
                fig.append(cap)
            else:
                fig.insert(0, cap)
            un_paragraph(fig)

    # An algorithm in commands the converter did not know: a line per step,
    # numbered as the listing is, loops indented, keywords bold, comments right.
    def command(n):
        if not isinstance(n, Tag) or 'ltx_ERROR' not in (n.get('class') or []):
            return None
        m = re.match(r'^\\([A-Za-z]+)$', _text(n))
        return m.group(1) if m else None

    def bold(text):
        k = soup.new_tag('span')
        k['class'] = ['ltx_text', 'ltx_font_bold']
        k.string = text
        return k

    for line in article.find_all(class_='ltx_listingline'):
        kids = list(line.contents)
        if not any(command(n) in ALG_LINE or command(n) == 'Comment' for n in kids):
            continue
        tag = next((n for n in kids if isinstance(n, Tag) and 'ltx_tag' in (n.get('class') or [])), None)
        numbered_listing = tag is not None and bool(re.search(r'\d', _text(tag)))
        digits = re.sub(r'\D+', '', _text(tag) if tag is not None else _text(line))
        num = max(0, int(digits) if digits else 0)
        lines = []
        cur = {'spec': {'plain': num == 0}, 'depth': 0, 'body': [], 'comment': None, 'first': True}
        lines.append(cur)
        depth = 0
        for n in kids:
            if n is tag:
                continue
            c = command(n)
            if c in ALG_LINE:
                spec = ALG_LINE[c]
                if spec.get('close'):
                    depth = max(0, depth - 1)
                cur = {'spec': spec, 'depth': depth, 'body': [], 'comment': None, 'first': False}
                lines.append(cur)
                if spec.get('open'):
                    depth += 1
                continue
            if c == 'Comment':
                cur['comment'] = []
                continue
            target = cur['comment'] if cur['comment'] is not None else cur['body']
            if c in ALG_INLINE:
                target.extend([bold(ALG_INLINE[c]), NavigableString(' ')])
                continue
            target.append(n)
        out = []
        for ln in lines:
            if ln['first'] and not any(isinstance(n, Tag) or n.strip() for n in ln['body']) and ln['comment'] is None:
                continue
            div = soup.new_tag('div')
            div['class'] = ['ltx_listingline']
            if numbered_listing:
                t = soup.new_tag('span')
                t['class'] = ['ltx_tag', 'ltx_tag_listingline']
                if not ln['spec'].get('plain'):
                    if not ln['first']:
                        num += 1
                    t.string = f'{num}:'
                div.append(t)
            body = soup.new_tag('span')
            body['class'] = ['ltx_alg_body']
            if ln['depth']:
                body['style'] = f"padding-left:{ln['depth'] * 1.5:g}em"
            if ln['spec'].get('pre'):
                body.append(bold(ln['spec']['pre']))
                body.append(NavigableString(' '))
            for n in ln['body']:
                body.append(n.extract())
            if ln['spec'].get('post'):
                body.append(NavigableString(' '))
                body.append(bold(ln['spec']['post']))
            div.append(body)
            if ln['comment'] is not None:
                cm = soup.new_tag('span')
                cm['class'] = ['ltx_alg_comment']
                cm.append(NavigableString('▷ '))
                for n in ln['comment']:
                    cm.append(n.extract())
                div.append(cm)
            out.append(div)
        for d in out:
            line.insert_before(d)
        line.decompose()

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
    # A drawing made to hold pictures that the converter lost (nothing in any
    # of its boxes, and a box of no width where a picture stood): what is left
    # of it goes, and its figure counts as having no picture.
    lost_pictures = set()
    for svg in article.select('figure svg'):
        fos = svg.find_all(lambda t: t.name.lower() == 'foreignobject')
        if not fos or any(_text(fo) or fo.find(['img', 'svg', 'object', 'embed', 'table', 'math']) for fo in fos):
            continue
        if not any(re.search(r'(^|;)\s*width:\s*0(\.0*)?pt', x.get('style') or '') for x in svg.select('.ltx_inline-block')):
            continue
        lost_pictures.update(id(f) for f in svg.find_parents('figure'))
        svg.extract()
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

    _rebuild_structures(soup, article)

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

    # Boxes set side by side in the running text (minipages one after another)
    # are one row, as printed: they become one block (web/js/arxiv.js rows).
    def is_box(n):
        return isinstance(n, Tag) and n.name == 'div' and 'ltx_minipage' in (n.get('class') or []) \
            and not n.find(['figure', 'section']) and not n.find(class_=['ltx_float', 'ltx_equation', 'ltx_equationgroup'])

    # the text's width: the default, or the widest box, if wider (no box is wider than a page)
    text_width = max([TEXT_WIDTH_PT] + [w for w in (_pt_width(m) for m in article.find_all(class_='ltx_minipage')) if w <= 600])

    def rows(children):
        kids = [c for c in children if isinstance(c, Tag)]
        out, i = [], 0
        while i < len(kids):
            j = i
            while is_box(kids[i]) and j + 1 < len(kids) and is_box(kids[j + 1]):
                j += 1
            if j == i:
                out.append(kids[i])
            else:
                row = soup.new_tag('div')
                row['class'] = ['ltx_minipage_row']
                kids[i].insert_before(row)
                line = 0.0      # boxes wider together than the text run on to a new line
                for k in range(i, j + 1):
                    w = _pt_width(kids[k])
                    if line > 0 and line + w > text_width * 1.01:
                        br = soup.new_tag('div')
                        br['class'] = ['ltx_row_break']
                        row.append(br)
                        line = 0.0
                    row.append(kids[k].extract())
                    line += w
                out.append(row)
            i = j + 1
        return out

    def walk(children, section_id, level):
        for child in rows(children):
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
            elif 'ltx_minipage_row' in classes:
                add_block(child, 'paragraph', section_id)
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

    def _empty_float(f):
        return f.name == 'figure' and not _has_content(f)

    def _empty_figure(f):
        return _empty_float(f) and float_type(f.get('class', [])) == 'figure'

    def _tables_only(n):
        # all it holds is tables: no words or pictures outside them
        if n.find(class_='ltx_tabular') is None:
            return False
        c = copy.copy(n)
        for t in c.find_all(class_='ltx_tabular'):
            t.decompose()
        return not _text(c) and c.find(pics) is None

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
        elif (_empty_float(f) and float_type(f.get('class', [])) == 'table' and last and last['type'] == 'paragraph'
                and last['section'] == section_id and _tables_only(last['node'])):
            # a table's caption with its table set just before it, outside: the table goes back above it
            cap = f.find('figcaption', recursive=False)
            node = last['node'].extract()
            if cap is not None:
                cap.insert_before(node)
            else:
                f.append(node)
            blocks.pop()
        # its own caption's number, else its first caption's, never a list's bullet
        own = next((c for c in f.find_all(True, recursive=False) if c.name == 'figcaption'), None)
        tag = (own.find(class_='ltx_tag') if own else None) or next((c.find(class_='ltx_tag') for c in f.find_all('figcaption') if c.find(class_='ltx_tag')), None) \
            or next((t for t in f.find_all(class_='ltx_tag') if 'ltx_tag_item' not in t.get('class', [])), None)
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
            if name is EMPTY_PICTURE:
                img.decompose()      # a file too small to hold a picture: the figure asks for one
                continue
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
        elif b['type'] == 'figure' and (id(node) in lost_pictures or not _has_content(node)):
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
    if len(response.content) < MIN_PICTURE_BYTES:
        return EMPTY_PICTURE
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
