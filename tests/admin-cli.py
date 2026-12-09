#!/usr/bin/env python3
"""Administrator bootstrap and role maintenance against an isolated prototype DB."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def main():
    with tempfile.TemporaryDirectory(prefix='gallery-admin-cli-') as temporary:
        var = Path(temporary) / 'var'
        environment = {key: value for key, value in os.environ.items() if not key.startswith('APP_')}
        environment.update(APP_VAR_DIR=str(var), APP_BASE_URL='http://127.0.0.1:18762', APP_STORAGE_DRIVER='local')

        def run(*arguments, expected=0, env=None):
            process = subprocess.run(['php', 'bin/admin.php', *arguments], cwd=ROOT, env=env or environment,
                                     text=True, capture_output=True, timeout=15)
            assert process.returncode == expected, (arguments, process.returncode, process.stdout, process.stderr)
            assert 'password_hash' not in process.stdout and '@example.test' not in process.stdout
            return json.loads(process.stdout) if process.stdout.startswith('{') else process

        run('--help')
        assert not var.exists(), 'Help should not initialize storage or keys'
        run('role', 'alice', 'root', expected=2)
        run('status', '../escape', expected=2)
        run(expected=2)
        assert not var.exists(), 'Invalid arguments should not initialize storage or keys'
        SCENARIOS.append('CLI argument validation and help execute before any prototype data initialization')

        # Open only the synthetic APP_VAR_DIR. Production paths are never inputs.
        subprocess.run(['php', '-r',
            'require "src/bootstrap.php"; $config=Gallery\\Config::load(); Gallery\\Database::open($config["var_dir"]);'],
            cwd=ROOT, env=environment, check=True, capture_output=True, text=True)
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            for number, username in enumerate(['alice', 'bob', 'carol'], 1):
                db.execute('INSERT INTO users(id,username,email,password_hash,created_at) VALUES (?,?,?,?,?)',
                           (str(number) * 20, username, username + '@example.test', 'synthetic-unused-password-hash', '2026-01-01T00:00:00Z'))
        initial = run('status')['users']
        assert len(initial) == 3 and all(user['role'] == 'user' for user in initial)
        promoted = run('promote', 'ALICE')
        assert promoted == {'user': {'username': 'alice', 'role': 'admin', 'status': 'active'}, 'changed': True}
        assert run('promote', 'alice')['changed'] is False
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT session_version FROM users WHERE username="alice"').fetchone()[0] == 1
        assert (var / 'secret.key').stat().st_mode & 0o777 == 0o600
        assert (var / 'secret.key').stat().st_size == 32
        SCENARIOS.append('existing account promotion bootstraps an administrator without automatic first-user elevation; no-op preserves session version')

        run('role', 'alice', 'user', expected=4)
        run('status', 'alice', 'disabled', expected=4)
        run('promote', 'missing_account', expected=3)
        run('status', 'missing_account', expected=3)
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT role,status,session_version FROM users WHERE username="alice"').fetchone() == ('admin', 'active', 1)
        SCENARIOS.append('demoting/disabling the last active administrator and changing an unknown account fail without mutation')

        assert run('role', 'bob', 'manager')['changed'] is True
        run('promote', 'bob')
        run('status', 'alice', 'disabled')
        run('role', 'alice', 'user')
        run('status', 'alice', 'active')
        run('role', 'bob', 'manager', expected=4)
        run('promote', 'carol')
        run('role', 'bob', 'manager')
        run('status', 'bob', 'disabled')
        assert run('status', 'bob')['users'] == [{'username': 'bob', 'role': 'manager', 'status': 'disabled'}]
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT role,status,session_version FROM users WHERE username="bob"').fetchone() == ('manager', 'disabled', 4)
            assert db.execute('SELECT role,status,session_version FROM users WHERE username="alice"').fetchone() == ('user', 'active', 4)
        SCENARIOS.append('role and status maintenance retains another active administrator and increments session version on every real privilege/state change')

        # Re-create two active administrators and race their demotion commands.
        run('promote', 'alice')
        processes = [subprocess.Popen(['php', 'bin/admin.php', 'role', username, 'user'], cwd=ROOT, env=environment,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for username in ['alice', 'carol']]
        results = []
        try:
            for process in processes:
                stdout, stderr = process.communicate(timeout=15)
                results.append((process.returncode, stdout, stderr))
        finally:
            for process in processes:
                if process.poll() is None:
                    process.kill()
                    process.communicate(timeout=3)
        assert sorted(result[0] for result in results) == [0, 4], results
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM users WHERE role="admin" AND status="active"').fetchone()[0] == 1
        SCENARIOS.append('concurrent demotions serialize under a write lock and cannot remove the last active administrator')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/admin-cli.py', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='temporary prototype database and generated key removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' administrator CLI workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'admin-cli-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
