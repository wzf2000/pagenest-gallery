#!/usr/bin/env python3
"""Exercise the running prototype with synthetic media and an isolated database."""

from __future__ import annotations

import contextlib
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
CHECKS = 0


def check(condition: bool, message: str) -> None:
    global CHECKS
    if not condition:
        raise AssertionError(message)
    CHECKS += 1


class Client:
    def __init__(self, base: str):
        self.base = base
        self.cookies = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.cookies)
        )
        self.csrf = ""

    def request(self, method: str, path: str, body=None, headers=None):
        request_headers = dict(headers or {})
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
            request_headers.setdefault("Content-Type", "application/json")
        request = urllib.request.Request(
            self.base + path, data=body, headers=request_headers, method=method
        )
        try:
            response = self.opener.open(request, timeout=20)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            payload = response.read()
            if response.headers.get_content_type() == "application/json":
                try:
                    payload = json.loads(payload)
                except ValueError as error:
                    raise AssertionError(f"Invalid JSON from {method} {path}") from error
            return response.status, payload, response.headers

    def session(self):
        status, body, _ = self.request("GET", "/api/session")
        check(status == 200 and isinstance(body.get("csrf"), str), "Session and CSRF are available")
        self.csrf = body["csrf"]
        return body

    def mutate(self, method: str, path: str, body=None, headers=None):
        request_headers = {"X-CSRF-Token": self.csrf}
        request_headers.update(headers or {})
        return self.request(method, path, body, request_headers)

    def upload(self, image: bytes, fields=None, file_field="files[]", filename="probe.png", path="/api/images", headers=None):
        boundary = "gallery-test-" + secrets.token_hex(12)
        parts = []
        for key, value in (fields or {}).items():
            parts.append(
                f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
            )
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\nContent-Type: image/png\r\n\r\n'.encode()
            + image + b"\r\n"
        )
        parts.append(f"--{boundary}--\r\n".encode())
        request_headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        request_headers.update(headers or {})
        return self.mutate("POST", path, b"".join(parts), request_headers)


@contextlib.contextmanager
def server(features=None, var_dir=None, site_private=False):
    with tempfile.TemporaryDirectory(prefix="gallery-http-test-") as temporary:
        root = Path(temporary)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        base = f"http://127.0.0.1:{port}"
        environment = dict(os.environ)
        environment["APP_VAR_DIR"] = str(var_dir or root / "var")
        environment["APP_BASE_URL"] = base
        environment["APP_FEATURES"] = json.dumps(features or {})
        environment["APP_SITE_PRIVATE"] = "1" if site_private else "0"
        with (root / "server.log").open("w+") as log:
            process = subprocess.Popen(
                ["php", "-d", "upload_max_filesize=12M", "-d", "post_max_size=120M", "-S", f"127.0.0.1:{port}", "-t", "public", "public/router.php"],
                cwd=ROOT,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            try:
                deadline = time.monotonic() + 12
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("Development server exited during startup")
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                            break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Development server did not become ready")
                        time.sleep(0.05)
                yield base, environment["APP_VAR_DIR"]
            except BaseException:
                log.flush()
                log.seek(0)
                print("\nDevelopment server log (last 6000 characters):\n" + log.read()[-6000:])
                raise
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=3)


def png() -> bytes:
    return subprocess.check_output([
        "php", "-r",
        "$im=imagecreatetruecolor(32,24);imagefill($im,0,0,imagecolorallocate($im,40,140,190));imagepng($im);imagedestroy($im);",
    ])


def register(client: Client, name: str):
    client.session()
    status, body, _ = client.mutate("POST", "/api/auth/register", {
        "username": name, "email": name + "@example.test", "password": "Example-test-password#42",
    })
    check(status == 201, f"Account {name} registration succeeds: {status} {body}")
    check(body["user"]["username"] == name, "Registration resolves the expected user")
    check("password_hash" not in body["user"] and "email" not in body["user"], "Public user has no private fields")
    client.csrf = body["csrf"]
    return body["user"]


def successful_upload(client: Client, image: bytes, fields=None):
    status, body, _ = client.upload(image, fields)
    check(status == 201, f"Image upload succeeds: {status} {body}")
    check(len(body["items"]) == 1, "Exactly one uploaded image is returned")
    uploaded = body["items"][0]
    check(uploaded["width"] == 32 and uploaded["height"] == 24, "Decoded image dimensions are accurate")
    check(not ({"original_path", "thumb_path", "medium_path", "delete_hash", "sha256"} & uploaded.keys()), "Image response omits internal storage and hashes")
    return uploaded, body


def missing(client: Client, path: str):
    status, body, _ = client.request("GET", path)
    check(status in (403, 404), f"Restricted resource is unavailable: {path} ({status})")
    return body


def main() -> None:
    image = png()
    with tempfile.TemporaryDirectory(prefix="gallery-shared-test-") as persistent:
        with server(var_dir=Path(persistent) / "var") as (base, var_dir):
            guest = Client(base)
            alice = Client(base)
            bob = Client(base)
            status, health, _ = guest.request("GET", "/api/health")
            check(status == 200 and health["ok"] is True, "HTTP health check passes")
            check(guest.session()["user"] is None, "Fresh session is anonymous")
            status, _, _ = guest.request("POST", "/api/auth/register", {"username": "nocrsf", "email": "csrf@example.test", "password": "Example-test-password#42"})
            check(status == 403, "Registration without CSRF is rejected")

            register(alice, "alice")
            register(bob, "bob")
            status, _, _ = alice.mutate("POST", "/api/auth/logout")
            check(status == 200, "Logout succeeds")
            check(alice.session()["user"] is None, "Logout removes session identity")
            status, _, _ = alice.mutate("POST", "/api/auth/login", {"username": "alice", "password": "incorrect-password"})
            check(status == 401, "Wrong password is rejected")
            status, login, _ = alice.mutate("POST", "/api/auth/login", {"username": "alice", "password": "Example-test-password#42"})
            check(status == 200 and login["user"]["username"] == "alice", "Valid login restores identity")
            alice.csrf = login["csrf"]

            public, _ = successful_upload(alice, image, {"title": "Integration square", "visibility": "public"})
            for variant, key in [("original", "url"), ("thumb", "thumb_url"), ("medium", "medium_url")]:
                path = urllib.parse.urlsplit(public[key]).path
                status, data, headers = guest.request("GET", path)
                check(status == 200 and isinstance(data, bytes) and len(data) > 0, f"Public {variant} image streams")
                check(headers.get("Content-Type", "").startswith("image/"), f"{variant} uses an image content type")
                check(headers.get("X-Content-Type-Options") == "nosniff", f"{variant} prevents content sniffing")
            status, listing, _ = guest.request("GET", "/api/images?q=" + urllib.parse.quote("Integration square"))
            check(status == 200 and public["id"] in {row["id"] for row in listing["items"]}, "Search finds matching public images")
            status, listing, _ = guest.request("GET", "/api/images?q=" + urllib.parse.quote("' OR 1=1 --"))
            check(status == 200 and listing["items"] == [], "Search SQL metacharacters remain literal")
            status, listing, _ = guest.request("GET", "/api/images?page=99999")
            check(status == 200 and listing["items"] == [], "Pagination beyond the result set is empty")

            status, before_albums, _ = guest.request("GET", "/api/albums")
            check(status == 200, "Public album listing is initially valid")
            status, _, _ = alice.mutate("POST", "/api/albums", b"title=%FF&visibility=public", {"Content-Type": "application/x-www-form-urlencoded"})
            check(status == 422, "Invalid UTF-8 album input is rejected before persistence")
            status, after_albums, _ = guest.request("GET", "/api/albums")
            check(status == 200 and len(before_albums["items"]) == len(after_albums["items"]), "Invalid album input cannot corrupt subsequent public listing")

            status, result, _ = alice.mutate("POST", "/api/albums", {"title": "Private project", "visibility": "private"})
            check(status == 201, "Private album creation succeeds")
            album = result["album"]
            private_parent, _ = successful_upload(alice, image, {"album_id": album["id"], "visibility": "public", "title": "Public flag private parent"})
            missing(guest, "/api/albums/" + album["id"])
            missing(bob, "/api/albums/" + album["id"])
            missing(guest, "/api/images/" + private_parent["id"])
            missing(bob, "/api/images/" + private_parent["id"])
            for variant in ["original", "thumb", "medium"]:
                missing(guest, f"/media/{private_parent['id']}/{variant}")
                missing(bob, f"/media/{private_parent['id']}/{variant}")
            status, _, headers = alice.request("GET", f"/media/{private_parent['id']}/original")
            check(status == 200 and "no-store" in headers.get("Cache-Control", ""), "Owner can stream private-parent media without shared caching")
            status, _, _ = alice.mutate("DELETE", "/api/albums/" + album["id"])
            check(status == 409, "Nonempty album deletion cannot expose its images")
            status, _, _ = bob.mutate("PATCH", "/api/images/" + private_parent["id"], {"visibility": "public"})
            check(status in (403, 404), "Another user cannot edit an image")
            status, _, _ = bob.mutate("DELETE", "/api/images/" + private_parent["id"])
            check(status in (403, 404), "Another user cannot delete an image")
            status, _, _ = bob.mutate("PATCH", "/api/albums/" + album["id"], {"visibility": "public"})
            check(status in (403, 404), "Another user cannot change album privacy")
            status, _, _ = bob.upload(image, {"album_id": album["id"]})
            check(status in (403, 404, 422), "Another user cannot upload into someone else's album")
            status, listings, _ = guest.request("GET", "/api/images")
            check(private_parent["id"] not in {row["id"] for row in listings["items"]}, "Private parent prevents gallery discovery")
            status, listings, _ = alice.request("GET", "/api/images?scope=mine")
            check(status == 200 and private_parent["id"] in {row["id"] for row in listings["items"]}, "Owner's private media remains in own library")

            unlisted, _ = successful_upload(alice, image, {"visibility": "unlisted", "title": "Unlisted reference"})
            status, detail, _ = guest.request("GET", "/api/images/" + unlisted["id"])
            check(status == 200 and detail["image"]["id"] == unlisted["id"], "Unlisted image is accessible with its random identifier")
            status, listings, _ = guest.request("GET", "/api/images?q=Unlisted")
            check(status == 200 and unlisted["id"] not in {row["id"] for row in listings["items"]}, "Unlisted image is excluded from search")
            status, _, headers = guest.request("GET", f"/media/{unlisted['id']}/thumb")
            check(status == 200 and "no-store" in headers.get("Cache-Control", ""), "Unlisted media avoids shared caching")

            anonymous, response = successful_upload(guest, image, {"title": "Guest upload"})
            token = response["delete_tokens"][anonymous["id"]]
            check(isinstance(token, str) and len(token) >= 20, "Guest receives a one-time deletion credential")
            status, detail, _ = guest.request("GET", "/api/images/" + anonymous["id"])
            check("delete_tokens" not in detail and token not in json.dumps(detail), "Deletion credential is not redisclosed")
            status, _, _ = guest.mutate("DELETE", "/api/images/" + anonymous["id"], {"delete_token": "wrong-token"})
            check(status in (401, 403, 404), "Wrong guest deletion token is rejected")
            status, _, _ = guest.mutate("DELETE", "/api/images/" + anonymous["id"], {"delete_token": token})
            check(status == 200, "Guest deletion token can delete its image")
            missing(guest, "/api/images/" + anonymous["id"])

            status, key, _ = alice.mutate("POST", "/api/keys", {"name": "ShareX test"})
            check(status == 201 and isinstance(key.get("key"), str), "API key can be created")
            status, keys, _ = alice.request("GET", "/api/keys")
            check(status == 200 and key["key"] not in json.dumps(keys) and "token_hash" not in json.dumps(keys), "API listing never rediscloses credentials")
            status, legacy, _ = guest.upload(image, {"key": key["key"], "title": "Legacy API image"}, file_field="source", path="/api/1/upload")
            check(status == 200 and legacy.get("status_code") == 200, f"Legacy multipart API accepts an issued key: {status} {legacy}")
            check(all(name in legacy["image"] for name in ["id", "url", "url_viewer", "image", "thumb", "medium"]), "Legacy response has upload-client fields")
            bearer = Client(base)
            status, _, _ = bearer.request("PATCH", "/api/images/" + public["id"], {"title": "Updated with API key"}, {"Authorization": "Bearer " + key["key"]})
            check(status == 200, "Bearer key permits authenticated mutation without browser CSRF")
            status, _, _ = alice.mutate("DELETE", "/api/keys/" + key["id"])
            check(status == 200, "API key can be revoked")
            status, _, _ = guest.upload(image, {"key": key["key"]}, file_field="source", path="/api/1/upload")
            check(status in (401, 403), "Revoked API key cannot upload")

            status, _, _ = guest.upload(b"<?php echo 'not an image'; ?>", filename="fake.png")
            check(status in (415, 422), "Executable text disguised as an image is rejected")
            status, _, _ = guest.mutate("POST", "/api/images", {"source": "http://127.0.0.1/private"})
            check(status in (400, 422), "Unsupported remote upload never fetches a private URL")
            for path in ["/app/env.php", "/var/gallery.sqlite", "/assets/../../src/Config.php", "/media/../../src/Config.php", "/%00"]:
                status, payload, _ = guest.request("GET", path)
                check(status in (400, 403, 404), f"Source/storage traversal is unavailable: {path}")
                check(not isinstance(payload, bytes) or b"<?php" not in payload, "Traversal never discloses PHP source")
            status, _, _ = alice.request("PATCH", "/api/images/" + public["id"], {"title": "CSRF attempt"}, {"X-CSRF-Token": "wrong"})
            check(status == 403, "Image mutation rejects incorrect CSRF even for owner")
            status, _, _ = alice.mutate("DELETE", "/api/images/" + private_parent["id"])
            check(status == 200, "Owner can delete private media")
            status, _, _ = alice.mutate("DELETE", "/api/albums/" + album["id"])
            check(status == 200, "Empty album can be deleted")

            status, result, _ = alice.mutate("POST", "/api/albums", {"title": "Retained private album", "visibility": "private"})
            check(status == 201, "Private album fixture is available for feature-switch regression")
            retained_album = result["album"]
            retained_image, _ = successful_upload(alice, image, {"album_id": retained_album["id"], "visibility": "public"})
            status, retained_key, _ = alice.mutate("POST", "/api/keys", {"name": "Feature switch test"})
            check(status == 201, "Credential fixture is available for feature-switch regression")

        with server({"uploads": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            client.session()
            status, _, _ = client.upload(image)
            check(status == 403, "Uploads switch is enforced at the backend")
            status, listing, _ = client.request("GET", "/api/images")
            check(status == 200 and listing["items"], "Disabling new uploads preserves existing gallery reads")
        with server({"guest_uploads": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            client.session()
            status, _, _ = client.upload(image)
            check(status in (401, 403), "Guest upload switch is enforced at the backend")
        with server({"search": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            status, _, _ = client.request("GET", "/api/images?q=Integration")
            check(status == 403, "Search switch is enforced at the backend")
            status, _, _ = client.request("GET", "/api/images")
            check(status == 200, "Disabling search preserves ordinary gallery reads")
        with server({"albums": False}, var_dir=Path(var_dir)) as (base, _):
            guest = Client(base)
            client = Client(base)
            client.session()
            status, login, _ = client.mutate("POST", "/api/auth/login", {"username": "alice", "password": "Example-test-password#42"})
            check(status == 200, "Accounts continue working with albums disabled")
            client.csrf = login["csrf"]
            status, _, _ = client.request("GET", "/api/albums")
            check(status == 403, "Albums switch is enforced at the album API")
            status, _, _ = client.request("GET", f"/api/images?album={retained_album['id']}&scope=mine")
            check(status == 403, "Owner scope cannot bypass disabled album filtering")
            status, _, _ = client.mutate("PATCH", "/api/images/" + public["id"], {"album_id": None})
            check(status == 403, "Disabled albums also rejects album assignment fields in image edits")
            status, _, _ = client.mutate("PATCH", "/api/images/" + public["id"], {"title": "Ordinary edit after albums disabled"})
            check(status == 200, "Disabling albums preserves ordinary image edits")
            missing(guest, "/api/images/" + retained_image["id"])
            missing(guest, f"/media/{retained_image['id']}/original")
        with server({"api_v1": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            status, _, _ = client.upload(image, {"key": retained_key["key"]}, file_field="source", path="/api/1/upload")
            check(status == 403, "Legacy API switch rejects valid keys at the backend")
        with server({"api_keys": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            status, _, _ = client.request("GET", "/api/images", headers={"Authorization": "Bearer " + retained_key["key"]})
            check(status == 403, "API key switch rejects bearer credentials at the backend")
        with server({"accounts": False}, var_dir=Path(var_dir)) as (base, _):
            client = Client(base)
            check(client.session()["user"] is None, "Visitor CSRF remains available when accounts are disabled")
            status, _, _ = client.mutate("POST", "/api/auth/register", {"username": "disabled", "email": "disabled@example.test", "password": "Example-test-password#42"})
            check(status == 403, "Accounts switch prevents account creation")
            status, features, _ = client.request("GET", "/api/features")
            check(status == 200 and not features["features"]["api_keys"] and not features["features"]["api_v1"], "Account feature dependency disables API credentials")

    print(f"PASS: {CHECKS} HTTP checks; isolated SQLite, synthetic PNG, owned servers cleaned up.")


if __name__ == "__main__":
    main()
