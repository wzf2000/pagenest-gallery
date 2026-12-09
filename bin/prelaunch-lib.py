"""Private, side-effect-free helpers for isolated prelaunch operations."""
from __future__ import annotations

import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import stat
import urllib.parse

ROOT = Path(__file__).resolve().parents[1]


class UnsafeOperation(Exception):
    pass


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        # Never echo unrecognized command-line values into service logs.
        print('{"ok":false,"error":"Invalid prelaunch arguments; use --help."}')
        raise SystemExit(2)


def path(value: str, exists: bool = True) -> Path:
    if not isinstance(value, str) or not value.startswith('/') or value == '/' or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise UnsafeOperation()
    if '\\' in value or '//' in value or any(part in ('.', '..') for part in value.split('/')):
        raise UnsafeOperation()
    candidate = Path(value)
    if candidate == ROOT / 'public' or ROOT / 'public' in candidate.parents or str(candidate).startswith('/www/wwwroot/'):
        raise UnsafeOperation()
    current = Path('/')
    for part in candidate.parts[1:]:
        current /= part
        if current.is_symlink():
            raise UnsafeOperation()
    if exists and not candidate.exists():
        raise UnsafeOperation()
    return candidate


def private_directory(value: str) -> Path:
    directory = path(value)
    info = directory.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077 or (os.geteuid() != 0 and info.st_uid != os.geteuid()):
        raise UnsafeOperation()
    return directory


def protected_json(value: str, maximum: int = 65536) -> dict:
    file = path(value)
    info = file.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > maximum or (os.geteuid() != 0 and info.st_uid != os.geteuid()):
        raise UnsafeOperation()
    descriptor = os.open(file, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
        opened = os.fstat(descriptor)
        if (opened.st_ino, opened.st_dev) != (info.st_ino, info.st_dev):
            raise UnsafeOperation()
        with os.fdopen(descriptor, 'rb', closefd=False) as stream:
            raw = stream.read(maximum + 1)
        if len(raw) != info.st_size or len(raw) > maximum:
            raise UnsafeOperation()
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise UnsafeOperation()
        return data
    finally:
        os.close(descriptor)


def preset(value: str) -> tuple[dict[str, str], dict]:
    # Reuse the existing allowlist and credential-file checks. run_path uses a
    # non-__main__ name, so it neither starts a server nor changes directories.
    launcher = runpy.run_path(str(ROOT / 'bin/serve-configured'))
    data = protected_json(value)
    environment, readiness = launcher['environment'](data)
    if 'APP_VAR_DIR' not in environment:
        raise UnsafeOperation()
    private_directory(environment['APP_VAR_DIR'])
    return environment, readiness


def preset_shape(data: dict) -> None:
    """Validate a backed-up path-only preset without requiring external keys."""
    launcher = runpy.run_path(str(ROOT / 'bin/serve-configured'))
    if not isinstance(data, dict) or set(data) - launcher['ALLOWED'] or any(not isinstance(v, str) or any(ord(c) < 32 or ord(c) == 127 for c in v) for v in data.values()):
        raise UnsafeOperation()
    for key in ('APP_VAR_DIR', 'APP_GITHUB_AUTH_FILE', 'APP_STORAGE_AUTH_FILE', 'APP_MAIL_AUTH_FILE', 'APP_CAPTCHA_AUTH_FILE'):
        if key in data:
            launcher['absolute_path'](data[key])
    launcher['feature_overrides'](data.get('APP_FEATURES'))
    if 'APP_BASE_URL' in data:
        launcher['origin'](data['APP_BASE_URL'])
    if 'APP_PORT' in data and (not re.fullmatch('[0-9]{1,5}', data['APP_PORT']) or not 1024 <= int(data['APP_PORT']) <= 65535):
        raise UnsafeOperation()
    if 'APP_STORAGE_PROFILE' in data and not re.fullmatch('[A-Za-z0-9_-]{1,64}', data['APP_STORAGE_PROFILE']):
        raise UnsafeOperation()
    if 'APP_STORAGE_DRIVER' in data and data['APP_STORAGE_DRIVER'] not in ('local', 'oss', 's3'):
        raise UnsafeOperation()
    try:
        # Includes APP_MEDIA_ORIGINS without loading remote storage credentials.
        launcher['runtime_settings'](data)
    except Exception:
        raise UnsafeOperation() from None


def database(directory: Path):
    return database_file(directory / 'gallery.sqlite')


def database_file(value: Path):
    file = path(str(value))
    info = file.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise UnsafeOperation()
    uri = 'file:' + urllib.parse.quote(str(file), safe='/') + '?mode=ro'
    connection = sqlite3.connect(uri, uri=True, timeout=5)
    connection.execute('PRAGMA query_only=ON')
    return contextlib.closing(connection)


def json_report(data: dict) -> None:
    print(json.dumps(data, ensure_ascii=False, sort_keys=True))
