"""The LaTeXML importer on a small invented page (no network)."""

import tempfile
import unittest
from pathlib import Path

from app import ingest

PAGE = """<html><body><article class="ltx_document">
<h1 class="ltx_title ltx_title_document">A Study of Garden Irrigation</h1>
<div class="ltx_abstract"><h6>Abstract</h6><p class="ltx_p">We water plants.</p></div>
<section class="ltx_section" id="S1"><h2 class="ltx_title">1 Method</h2>
  <div class="ltx_para" id="S1.p1"><p class="ltx_p">The pump feeds the hose, see
    <a class="ltx_ref" href="#S1.F1">Figure 1</a> and <a class="ltx_ref" href="#S1.T1">Table 1</a>
    and <a class="ltx_ref" href="#bib.bib1">[1]</a>.</p></div>
  <figure class="ltx_figure" id="S1.F1"><object type="image/svg+xml" data="x/pump.svg"></object>
    <figcaption><span class="ltx_tag ltx_tag_figure">Figure 1: </span>The pump.</figcaption></figure>
  <section class="ltx_subsection" id="S1.SS1"><h3 class="ltx_title">1.1 Valve timing</h3>
    <div class="ltx_para" id="S1.SS1.p1"><p class="ltx_p">Valves open at dawn.</p>
      <figure class="ltx_table" id="S1.T1"><figcaption><span class="ltx_tag ltx_tag_table">Table 1: </span>Times.</figcaption>
      <table class="ltx_tabular"><tr><td>6am</td></tr></table></figure></div>
  </section>
  <figure class="ltx_figure" id="S1.F2"><figcaption><span class="ltx_tag">Figure 2: </span>Lost image.</figcaption></figure>
</section>
<section class="ltx_section" id="S2"><h2 class="ltx_title">2 Experiments</h2>
  <div class="ltx_para" id="S2.p1"><p class="ltx_p">It worked <script>alert(1)</script>.</p></div></section>
<section class="ltx_bibliography" id="bib"><h2 class="ltx_title">References</h2>
  <ul class="ltx_biblist"><li class="ltx_bibitem" id="bib.bib1">A. Gardener. Hoses. 1999.</li></ul></section>
</article></body></html>"""


class LatexmlImport(unittest.TestCase):
    def setUp(self):
        fetched = []

        def fetcher(url, _dir):
            fetched.append(url)
            return 'pump.svg' if url.endswith('pump.svg') else None
        self.fetched = fetched
        self.out = Path(tempfile.mkdtemp(prefix='study-test-'))
        self.p = ingest.build_from_latexml(PAGE, 'https://example.org/html/0000.00000v1', 'toy', self.out, asset_fetcher=fetcher)
        self.by_label = {b['label']: b for b in self.p['blocks'] if b['label']}

    def test_blocks_and_types(self):
        types = [b['type'] for b in self.p['blocks']]
        self.assertEqual(types, ['paragraph', 'paragraph', 'figure', 'paragraph', 'table', 'figure', 'paragraph', 'references'])

    def test_object_svg_becomes_image_resolved_like_a_browser(self):
        self.assertIn('assets/pump.svg', self.by_label['Figure 1']['html'])
        self.assertEqual(self.fetched, ['https://example.org/html/x/pump.svg'])

    def test_figure_without_image_is_reported(self):
        self.assertTrue(any('Figure 2' in m for m in self.p['missing_assets']))

    def test_references_link_to_blocks(self):
        para = self.p['blocks'][1]
        kinds = {r['kind']: r['target'] for r in para['refs']}
        self.assertEqual(kinds['figure'], self.by_label['Figure 1']['id'])
        self.assertEqual(kinds['table'], self.by_label['Table 1']['id'])
        self.assertEqual(kinds['citation'], self.p['blocks'][-1]['id'])

    def test_sections_and_categories(self):
        cats = {s['id']: s['category'] for s in self.p['sections']}
        self.assertEqual(cats['S1'], 'method')
        self.assertEqual(cats['S1.SS1'], 'method')     # inherits from its parent
        self.assertEqual(cats['S2'], 'results')

    def test_scripts_removed(self):
        self.assertNotIn('<script', ''.join(b['html'] for b in self.p['blocks']))

    def test_bundle_check_rejects_dangling_refs(self):
        bad = {'blocks': [{'id': 'b1', 'type': 'paragraph', 'html': '', 'refs': [{'target': 'b9'}]}], 'sections': []}
        with self.assertRaises(ingest.ImportError_):
            ingest.validate_bundle(bad)

    def test_picture_file_with_no_picture_is_asked_for(self):
        out = Path(tempfile.mkdtemp(prefix='study-test-'))
        p = ingest.build_from_latexml(PAGE, 'https://example.org/html/0000.00000v1', 'toy', out,
                                      asset_fetcher=lambda url, _d: ingest.EMPTY_PICTURE)
        fig = next(b for b in p['blocks'] if b['label'] == 'Figure 1')
        self.assertNotIn('<img', fig['html'])
        self.assertIn('Figure 1: no image in the source HTML', p['missing_assets'])

    def test_zip_has_the_dashboard_layout(self):
        import zipfile
        (self.out / 'toy' / 'assets' / 'pump.svg').write_text('<svg/>')
        z = ingest.write_zip(self.out / 'toy', self.out / 'toy.zip')
        self.assertEqual(sorted(zipfile.ZipFile(z).namelist()), ['toy/assets/pump.svg', 'toy/paper.json'])


# Things the converter writes in a form a browser cannot lay out (invented).
REBUILT = """<html><body><article class="ltx_document">
<h1 class="ltx_title ltx_title_document">Rain Barrels</h1>
<section class="ltx_section" id="S1"><h2 class="ltx_title">1 Barrels</h2>
  <div class="ltx_para" id="S1.p1"><p class="ltx_p">Two barrels.</p></div>
  <div class="ltx_para" id="S1.p2"><p class="ltx_p">= <span class="ltx_text ltx_font_bold">Date</span>: 1 May 2020, x = 2</p></div>
  <div class="ltx_logical-block ltx_minipage ltx_align_top" style="width:60pt;"><div class="ltx_para"><p class="ltx_p">Day 1</p><p class="ltx_p">4 litres</p></div></div>
  <div class="ltx_logical-block ltx_minipage ltx_align_top" style="width:60pt;"><div class="ltx_para"><p class="ltx_p">Day 2</p><p class="ltx_p">9 litres</p></div></div>
  <figure class="ltx_figure" id="S1.F1"><p class="ltx_p"><span class="ltx_inline-block" style="width:300pt;">
    <span class="ltx_inline-block" style="width:150pt;"><img src="a.png" width="200" height="100">
      <figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Oak barrel.</figcaption></span>
    <span class="ltx_inline-block" style="width:150pt;"><img src="b.png" width="200" height="100">
      <figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 2: </span>Steel barrel.</figcaption></span>
  </span></p></figure>
  <figure class="ltx_table" id="S1.T1"><figcaption><span class="ltx_tag ltx_tag_table">Table 1: </span>Volumes.</figcaption>
    <p class="ltx_p"><span class="ltx_tabular"><span class="ltx_tbody">
      <span class="ltx_tr"><span class="ltx_td">Barrel</span><span class="ltx_td ltx_colspan ltx_colspan_2">Litres</span></span>
      <span class="ltx_tr"><span class="ltx_td">Oak</span><span class="ltx_td">200</span><span class="ltx_td">210</span></span>
    </span></span></p></figure>
  <figure class="ltx_float ltx_float_algorithm" id="alg1"><figcaption><span class="ltx_tag">Algorithm 1 </span>Filling.</figcaption>
    <div class="ltx_listing ltx_listing"><div class="ltx_listingline"><span class="ltx_tag ltx_tag_listingline">0:</span>a barrel
      <span class="ltx_ERROR undefined">\\State</span>open the tap <span class="ltx_ERROR undefined">\\Comment</span>slowly
      <span class="ltx_ERROR undefined">\\For</span>each hour <span class="ltx_ERROR undefined">\\State</span>check the level
      <span class="ltx_ERROR undefined">\\EndFor</span></div></div></figure>
</section></article></body></html>"""


class RebuiltStructures(unittest.TestCase):
    def setUp(self):
        out = Path(tempfile.mkdtemp(prefix='study-test-'))
        self.p = ingest.build_from_latexml(REBUILT, 'https://example.org/html/0000.00001v1', 'rb', out,
                                           asset_fetcher=lambda url, _d: url.rsplit('/', 1)[-1])
        self.by_label = {b['label']: b for b in self.p['blocks'] if b['label']}

    def test_float_of_captioned_parts_becomes_one_figure_per_part(self):
        html = self.by_label['Figure 1']['html']
        self.assertEqual(html.count('<figure class="ltx_figure ltx_centering">'), 2)
        self.assertNotIn('width:150pt', html)          # no longer squeezed side by side
        self.assertNotIn('<p ', html)                  # a paragraph cannot hold a figure

    def test_span_table_becomes_a_table_with_its_spans(self):
        html = self.by_label['Table 1']['html']
        self.assertIn('<table class="ltx_tabular">', html)
        self.assertIn('colspan="2"', html)
        self.assertNotIn('<p ', html)

    def test_boxes_side_by_side_are_one_row(self):
        row = next(b for b in self.p['blocks'] if 'Day 1' in b['text'])
        self.assertIn('ltx_minipage_row', row['html'])
        self.assertEqual(row['text'], 'Day 1 4 litres Day 2 9 litres')

    def test_symbol_written_as_equals_goes(self):
        dated = next(b for b in self.p['blocks'] if 'Date' in b['text'])
        self.assertEqual(dated['text'], 'Date : 1 May 2020, x = 2')      # an "=" inside the line stays

    def test_unknown_algorithm_commands_become_lines(self):
        alg = self.by_label['Algorithm 1']
        self.assertNotIn('\\State', alg['text'])
        self.assertIn('1: open the tap', alg['text'])
        self.assertIn('2: for each hour do', alg['text'])
        self.assertIn('3: check the level', alg['text'])
        self.assertIn('4: end for', alg['text'])
        self.assertIn('▷ slowly', alg['text'])
        self.assertIn('padding-left:1.5em', alg['html'])   # the loop body is indented


if __name__ == '__main__':
    unittest.main()
