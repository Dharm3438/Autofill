"""The MIS parser now lives in app/services/portal_mis.py (the Subsidy check
page reads the same file). `import portal_mis` from a script gets that module."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services import portal_mis as _module  # noqa: E402

sys.modules[__name__] = _module
