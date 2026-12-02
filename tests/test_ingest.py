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

    def test_zip_has_the_dashboard_layout(self):
        import zipfile
        (self.out / 'toy' / 'assets' / 'pump.svg').write_text('<svg/>')
        z = ingest.write_zip(self.out / 'toy', self.out / 'toy.zip')
        self.assertEqual(sorted(zipfile.ZipFile(z).namelist()), ['toy/assets/pump.svg', 'toy/paper.json'])


if __name__ == '__main__':
    unittest.main()
