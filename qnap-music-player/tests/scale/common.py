"""Shared helpers. Configure with environment variables:

NAV_URL   Web or Navidrome origin   (default http://127.0.0.1:18090)
NAV_USER  account name              (default admin)
NAV_PASS  account password          (required)
"""
import hashlib, json, os, secrets, struct, time, urllib.parse, urllib.request

MARKER = ".synthetic-scale-test-library"
URL = os.environ.get("NAV_URL", "http://127.0.0.1:18090").rstrip("/")
USER = os.environ.get("NAV_USER", "admin")
PASSWORD = os.environ.get("NAV_PASS", "")


def api(method, **params):
    """Call a Subsonic method; returns (body, milliseconds, bytes)."""
    if not PASSWORD:
        raise SystemExit("Set NAV_PASS")
    salt = secrets.token_hex(6)
    params.update(u=USER, t=hashlib.md5((PASSWORD + salt).encode()).hexdigest(),
                  s=salt, v="1.16.1", c="scale-test", f="json")
    start = time.perf_counter()
    raw = urllib.request.urlopen(f"{URL}/rest/{method}.view?" + urllib.parse.urlencode(params), timeout=120).read()
    elapsed = (time.perf_counter() - start) * 1000
    body = json.loads(raw)["subsonic-response"]
    if body.get("status") != "ok":
        raise RuntimeError(body)
    return body, elapsed, len(raw)


def q(method, **params):
    return api(method, **params)[0]


def scan(full=False):
    """Start a scan and wait for it; returns (seconds, song count)."""
    start = time.time()
    q("startScan", fullScan=str(full).lower())
    time.sleep(1)
    while q("getScanStatus")["scanStatus"]["scanning"]:
        time.sleep(0.5)
    return time.time() - start, q("getScanStatus")["scanStatus"]["count"]


def songs(term, count=200):
    return q("search3", query=term, songCount=count, albumCount=0, artistCount=0)["searchResult3"].get("song", [])


def _frame(fid, text):
    data = b"\x01" + "﻿".encode("utf-16-le") + text.encode("utf-16-le")
    return fid.encode() + struct.pack(">I", len(data)) + b"\x00\x00" + data


def write_mp3(path, base_audio, title, artist, album, track, year="2020", genre="Pop"):
    """Write base_audio with an ID3v2.3 tag (UTF-16, so CJK works)."""
    frames = b"".join(_frame(fid, value) for fid, value in [
        ("TIT2", title), ("TPE1", artist), ("TPE2", artist), ("TALB", album),
        ("TRCK", str(track)), ("TYER", year), ("TCON", genre)])
    n = len(frames)
    size = bytes([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"ID3\x03\x00\x00" + size + frames + base_audio)
