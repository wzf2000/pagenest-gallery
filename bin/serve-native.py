#!/usr/bin/env python3
"""Replace the launcher with PHP using validated, bounded native request limits."""
from __future__ import annotations

import os
from pathlib import Path
import re
import runpy
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]


def main():
    try:
        helper = runpy.run_path(str(ROOT / 'bin/serve-configured'))
        helper['runtime_settings'](os.environ)
        limits = helper['upload_limits'](os.environ)
        port = os.environ.get('APP_PORT', '18762')
        if not re.fullmatch(r'[0-9]{1,5}', port) or not 1024 <= int(port) <= 65535:
            raise ValueError()
        php = shutil.which('php')
        if not php:
            raise ValueError()
        # Multipart overhead is bounded separately from the per-file ceiling;
        # JSON needs room for Base64 and is never silently clamped by PHP.
        post = max(110 * 1024 * 1024,
                   limits['max_upload_bytes'] * limits['max_batch'] + 1024 * 1024,
                   limits['max_json_bytes'])
        arguments = [php, '-d', 'upload_max_filesize=' + str(limits['max_upload_bytes']),
                     '-d', 'post_max_size=' + str(post),
                     '-d', 'max_file_uploads=' + str(limits['max_batch']),
                     '-d', 'memory_limit=384M', '-S', '127.0.0.1:' + port,
                     '-t', 'public', 'public/router.php']
        os.chdir(ROOT)
        os.execvpe(php, arguments, os.environ)
    except Exception:
        print('Native upload limits or runtime launch configuration are invalid.', file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
