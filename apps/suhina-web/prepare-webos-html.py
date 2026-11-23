# SPDX-License-Identifier: GPL-3.0-or-later
"""Keep the iframe bootstrap compatible with the WebOS content security policy."""

import os
from pathlib import Path
import re

html = Path(os.environ["TRUNK_STAGING_DIR"]) / "index.html"
source = html.read_text(encoding="utf-8")
output, count = re.subn(
    r'<script type="module">\s*import init from \'\./suhina-web\.js\';.*?</script>',
    "",
    source,
    flags=re.DOTALL,
)
if count != 1 or 'src="./startup.mjs"' not in output:
    raise SystemExit("The generated Suhina loader changed. Check the WebOS bootstrap.")
html.write_text(output, encoding="utf-8")
