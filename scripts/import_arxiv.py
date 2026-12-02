"""Make a reader bundle (.zip) from an arXiv paper's HTML version, then upload
the zip on the dashboard's Papers tab.

    .venv\\Scripts\\python.exe scripts\\import_arxiv.py 2401.01234v2 [--id short-id] [--out bundles]

Prints any figure whose image is missing from arXiv's HTML build; if there is
one, use scripts/import_pdf.py for that paper instead.
"""

import argparse
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import ingest  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('ref', help='arXiv id or link, with a version for a fixed text (e.g. 2401.01234v2)')
    ap.add_argument('--id', default=None, help='short paper id (default: the arXiv id)')
    ap.add_argument('--out', default='bundles')
    args = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        try:
            paper = ingest.import_arxiv(args.ref, tmp, args.id and ingest.slug(args.id))
        except ingest.ImportError_ as exc:
            print('FAILED:', exc)
            return 1
        z = ingest.write_zip(Path(tmp) / paper['id'], Path(args.out) / f"{paper['id']}.zip")
    counts = {t: sum(1 for b in paper['blocks'] if b['type'] == t) for t in ('paragraph', 'figure', 'table', 'algorithm')}
    links = sum(1 for b in paper['blocks'] for r in b['refs'] if r['kind'] in ('figure', 'table', 'algorithm'))
    print(f'wrote {z}: "{paper["title"][:70]}" {len(paper["blocks"])} blocks {counts}, {links} in-text figure/table links')
    for m in paper.get('missing_assets', []):
        print('CHECK:', m)
    return 0


if __name__ == '__main__':
    sys.exit(main())
