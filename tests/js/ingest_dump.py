"""Print app.ingest's result for a page as JSON (for tests/js/ingest_parity.mjs).
Every image counts as fetched under the same name the browser importer gives it."""
import hashlib, json, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app import ingest
from tests.test_ingest import PAGE

def fetcher(url, _dir):
    ext = Path(url.split('?')[0]).suffix.lower() or '.png'
    if ext not in ('.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'):
        ext = '.png'
    return hashlib.sha1(url.encode()).hexdigest()[:16] + ext

src, base = sys.argv[1], sys.argv[2]
html = PAGE if src == '-' else Path(src).read_text(encoding='utf-8')
paper = ingest.build_from_latexml(html, base, 'x', tempfile.mkdtemp(), asset_fetcher=fetcher)
sys.stdout.buffer.write(json.dumps(paper, ensure_ascii=False).encode('utf-8'))
