#!/usr/bin/env python3
"""Compare large-gallery read latency using only temporary, synthetic data."""
from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import statistics
import tempfile
import time

import integration as h


def seed(path: Path, owner: str, image_count: int) -> str:
    now = "2025-04-01T12:00:00Z"
    albums = [format(0xA0000 + n, "020x") for n in range(55)]
    large_count = image_count * 5 // 6
    with sqlite3.connect(path) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.executemany(
            "INSERT INTO albums(id,user_id,title,description,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
            [(aid, owner, "Synthetic album " + str(i), "Synthetic listing benchmark", "public", now, now)
             for i, aid in enumerate(albums)],
        )
        rows = []
        for index in range(image_count):
            iid = format(index + 1, "020x")
            aid = albums[0] if index < large_count else albums[1 + (index - large_count) % 54]
            path = "synthetic/" + iid + ".png"
            rows.append((iid, owner, aid, "Synthetic image " + str(index), "Synthetic description " * 6,
                         iid + ".png", "image/png", "png", 1280, 960, 123456, "0" * 64,
                         "public", path, path, path, now, now))
        db.executemany(
            "INSERT INTO images(id,user_id,album_id,title,description,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
        assert db.execute("SELECT COUNT(*) FROM images").fetchone()[0] == image_count
        assert db.execute("SELECT COUNT(*) FROM albums").fetchone()[0] == 55
    return albums[0]


def run(args) -> dict:
    h.ROOT = Path(args.root).resolve()
    report = {"format": "gallery-large-listing-benchmark-v1", "ok": False, "label": args.label,
              "synthetic_only": True, "production_data_or_credentials_read": False,
              "cloud_requests": 0, "image_count": args.images, "album_count": 55,
              "requests_per_endpoint": args.repeat, "endpoints": {}}
    with tempfile.TemporaryDirectory(prefix="gallery-listing-perf12-") as temp:
        # integration.server may print its captured log on failure. Even a
        # synthetic benchmark should keep its public output aggregate-only.
        with contextlib.redirect_stdout(io.StringIO()):
            with h.server(var_dir=Path(temp) / "runtime", site_private=True) as (base, var):
                bootstrap = h.Client(base)
                h.register(bootstrap, "perf12_bootstrap")
                owner = h.Client(base)
                user = h.register(owner, "perf12_owner")
                large = seed(Path(var) / "gallery.sqlite", user["id"], args.images)
                endpoints = [
                    ("gallery_first_page", "/api/images?page=1", args.images),
                    ("my_images_first_page", "/api/images?scope=mine&page=1", args.images),
                    ("large_album_first_page", "/api/images?album=" + large + "&page=1", args.images * 5 // 6),
                    ("my_album_index", "/api/albums?scope=mine", None),
                ]
                for name, endpoint, expected in endpoints:
                    values = []
                    sizes = []
                    for attempt in range(args.repeat):
                        start = time.perf_counter()
                        status, body, headers = owner.request("GET", endpoint)
                        elapsed = (time.perf_counter() - start) * 1000
                        assert status == 200 and isinstance(body, dict), "Listing request failed"
                        if expected is None:
                            assert len(body["items"]) == 55
                            assert sum(a["image_count"] for a in body["items"]) == args.images
                        else:
                            assert len(body["items"]) == 24
                            assert body["total"] == expected
                            assert body["pages"] == (expected + 23) // 24
                            assert body["page"] == 1
                        values.append(round(elapsed, 3))
                        sizes.append(len(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()))
                    report["endpoints"][name] = {
                        "samples_ms": values, "median_ms": round(statistics.median(values), 3),
                        "maximum_ms": round(max(values), 3),
                        "response_json_bytes": sizes[0], "api_contract_valid": True,
                    }
                with sqlite3.connect(Path(var) / "gallery.sqlite") as db:
                    assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                    assert db.execute("SELECT COUNT(*) FROM images").fetchone()[0] == args.images
                    assert db.execute("SELECT COUNT(*) FROM albums").fetchone()[0] == 55
                    report["schema_version"] = db.execute("PRAGMA user_version").fetchone()[0]
                report.update(ok=True, database_integrity=True, seeded_records_unchanged=True)
    report["temporary_server_and_data_removed"] = True
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--label", choices=["before", "after"], required=True)
    parser.add_argument("--report", required=True)
    parser.add_argument("--images", type=int, default=12000)
    parser.add_argument("--repeat", type=int, default=3)
    args = parser.parse_args()
    if not 120 <= args.images <= 100000 or not 1 <= args.repeat <= 10:
        parser.error("Benchmark bounds invalid")
    destination = Path(args.report)
    if destination.exists():
        parser.error("Report already exists")
    os.umask(0o077)
    try:
        report = run(args)
    except Exception as error:
        report = {"format": "gallery-large-listing-benchmark-v1", "ok": False,
                  "label": args.label, "synthetic_only": True, "error_type": type(error).__name__}
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(report, indent=2) + "\n")
    destination.chmod(0o600)
    print(json.dumps(report))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
