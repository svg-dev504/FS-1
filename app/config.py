"""Settings for the local scripts (the website itself is configured in web/config.js)."""

import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
ROOT = APP_DIR.parent
PROMPTS_DIR = APP_DIR / 'prompts'


def _load_dotenv(path):
    """Minimal .env reader: KEY=VALUE lines. Values are never printed."""
    if not path.exists():
        return
    for line in path.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            key, value = line.split('=', 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv(ROOT / '.env')
_load_dotenv(ROOT.parent / '.env')     # the main project's .env holds the Gemini key

AGENT_MODELS = [m.strip() for m in os.environ.get('STUDY_AGENT_MODELS', 'gemini-3.6-flash,gemini-3.8-flash').split(',') if m.strip()]
GEMINI_API_KEY = os.environ.get('GEMINI_API_KEY', '')
