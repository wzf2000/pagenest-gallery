#!/usr/bin/env python3
"""Cross-language configuration validation; only temporary synthetic fixtures."""
from pathlib import Path
import json
import os
import runpy
import shutil
import subprocess
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
launcher = runpy.run_path(str(ROOT / 'bin/serve-configured'))
prelaunch = runpy.run_path(str(ROOT / 'bin/prelaunch-lib.py'))
invalid = launcher['InvalidPreset']


def require(value):
    if not value:
        raise AssertionError('Media origin configuration fixture failed')


valid_cases = [None, '', '{}',
    json.dumps({'production-oss':'https://pic.example.test'}),
    json.dumps({'production-oss':'HTTPS://PIC.EXAMPLE.TEST:443/', 'legacy_oss-2':'https://older.example.test'}),
    json.dumps({'0':'https://numeric-profile.example.test'}),
    json.dumps({'production-oss':'https://pic.example.test:0443'}),
    json.dumps({'production-oss':'https://pic.example.test:'}),
]
bad_urls = ['http://pic.example.test', 'https://localhost', 'https://a.localhost',
    'https://127.0.0.1', 'https://127.1', 'https://0x7f.0.0.1', 'https://example.0x7f',
    'https://[::1]', 'https://pic.example.test.', 'https://pic.example.test/path',
    'https://pic.example.test//', 'https://pic.example.test/?q=a', 'https://pic.example.test?',
    'https://pic.example.test#', 'https://user@pic.example.test', 'https://user:pass@pic.example.test',
    'https://pic.example.test:444', 'https://pic.example.test:-1', 'https://pic.example.test:65536',
    'https://pic.example.test\\other.test', 'https://pic.example.test\n',
    ' https://pic.example.test', 'https://pic.exa mple.test', 'https://pic.exa_mple.test',
    'https://-pic.example.test', 'https://pic-.example.test', 'https://pic..example.test',
    'https://éxample.test', 'https://' + 'a' * 64 + '.test',
    'https://' + '.'.join(['a' * 63] * 4) + '.test', 'https://pic.example.test/%2f']
bad_cases = ['[]','null','true','"https://pic.example.test"','{', '{"production-oss":1}',
    '{"production-oss":null}', '{"bad profile":"https://pic.example.test"}',
    json.dumps({'a' * 65:'https://pic.example.test'}), json.dumps({'':'https://pic.example.test'})]
bad_cases += [json.dumps({'production-oss':url}) for url in bad_urls]
extra = {'APP_MEDIA_DELIVERY':'oss-redirect','APP_MEDIA_URL_TTL':'300',
         'APP_MAX_UPLOAD_BYTES':'52428800','APP_MAX_PIXELS':'100000000',
         'APP_FEATURES':'{"guest_uploads":false}'}
cases = [{'raw':raw} for raw in valid_cases + bad_cases]
cases.append({'raw':valid_cases[3], 'extra':extra})
php_bin = os.environ.get('PHP_BIN') or shutil.which('php') or 'php'
result = subprocess.run([php_bin, str(ROOT / 'tests/media-origin-config11.php')],
    input=json.dumps(cases), text=True, capture_output=True, check=True, timeout=60)
php = json.loads(result.stdout)
require(len(php) == len(cases))
normalizations = []
for index, raw in enumerate(valid_cases):
    expected = launcher['media_origins'](raw)
    require(php[index]['valid'] and php[index]['origins'] == expected)
    normalizations.append(expected)
for index, raw in enumerate(bad_cases, len(valid_cases)):
    try:
        launcher['media_origins'](raw)
    except invalid:
        pass
    else:
        raise AssertionError('Unsafe browser origin accepted by launcher')
    require(not php[index]['valid'] and not php[index]['runtime_initialized'] and php[index]['error_safe'])
require(php[-1]['valid'] and php[-1]['ttl'] == 300 and php[-1]['max_upload_bytes'] == 52428800
        and php[-1]['max_pixels'] == 100000000 and php[-1]['guest_uploads'] is False)
require(php[0]['ttl'] == 60 and php[0]['max_upload_bytes'] == 10485760)

with tempfile.TemporaryDirectory(prefix='gallery-origin-launcher11-') as temporary:
    os.chmod(temporary, 0o700)
    preset = {'APP_VAR_DIR':temporary,'APP_BASE_URL':'https://gallery.example.test',
              'APP_MEDIA_ORIGINS':valid_cases[3], **extra}
    clean = {key:value for key,value in os.environ.items() if not key.startswith('APP_')}
    with patch.dict(os.environ, clean, clear=True):
        environment, readiness = launcher['environment'](preset)
        require(environment['APP_MEDIA_ORIGINS'] == valid_cases[3]
                and readiness['custom_media_origins_configured'] is True)
        prelaunch['preset_shape'](preset)
        without = {key:value for key,value in preset.items() if key != 'APP_MEDIA_ORIGINS'}
        require(launcher['environment'](without)[1]['custom_media_origins_configured'] is False)
        prelaunch['preset_shape'](without)
        for raw in bad_cases:
            malformed = {**preset, 'APP_MEDIA_ORIGINS':raw}
            for call in [lambda:launcher['environment'](malformed),lambda:prelaunch['preset_shape'](malformed)]:
                try:
                    call()
                except (invalid, prelaunch['UnsafeOperation']):
                    pass
                else:
                    raise AssertionError('Unsafe preset origin accepted')
        for delta in [{'APP_MEDIA_URL_TTL':'301'}, {'APP_MAX_PIXELS':'100000001'},
                      {'APP_FEATURES':'{"guest_uploads":"false"}'}]:
            try:
                launcher['environment']({**preset, **delta})
            except invalid:
                pass
            else:
                raise AssertionError('Original configuration fence bypassed')

report = {'ok':True,'format':'media-origin-config11-v1','group_count':5,
          'valid_origin_cases':len(valid_cases),'invalid_origin_cases':len(bad_cases),
          'groups':['PHP and Python defaults and normalized profile maps agree',
                    'Invalid shapes, profiles and origin authorities fail before runtime initialization',
                    'New origins preserve independent upload, TTL and feature overrides',
                    'Launcher readiness and backup preset validation accept optional origins consistently',
                    'Existing TTL, pixel limit and boolean feature fences remain enforced'],
          'production_changed':False,'external_requests':0}
out = Path('/tmp/evidence/validation/phase11');out.mkdir(parents=True,exist_ok=True)
(out / 'media-origin-config-report.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps(report))
