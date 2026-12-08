"""Response times of the calls the Web player makes: python3 bench_api.py"""
import statistics
from common import api, q


def bench(label, method, runs=5, **params):
    times = []
    for _ in range(runs):
        body, ms, size = api(method, **params)
        times.append(ms)
    print(f"{label:<34} median {statistics.median(times):7.1f} ms  max {max(times):7.1f} ms  {size / 1024:7.1f} KB")
    return body


status = q("getScanStatus")["scanStatus"]
print(f"songs={status.get('count')} folders={status.get('folderCount')} lastScan={status.get('lastScan')}")
first = bench("ping", "ping")
page = bench("albums newest, page 1 (60)", "getAlbumList2", type="newest", size=60, offset=0)
bench("albums newest, offset 5000", "getAlbumList2", type="newest", size=60, offset=5000)
bench("albums by name, page 1", "getAlbumList2", type="alphabeticalByName", size=60, offset=0)
bench("albums random 60", "getAlbumList2", type="random", size=60)
artists = bench("all artists (getArtists)", "getArtists")
everyone = [a for group in artists["artists"].get("index", []) for a in group.get("artist", [])]
print(f"  artists: {len(everyone)}")
if everyone:
    bench("one artist (getArtist)", "getArtist", id=everyone[len(everyone) // 2]["id"])
albums = page["albumList2"].get("album", [])
if albums:
    bench("album detail (getAlbum)", "getAlbum", id=albums[0]["id"])
for term in ["夜光", "Fire", "王", "zzzz不存在"]:
    bench(f"search '{term}'", "search3", query=term, songCount=50, albumCount=30, artistCount=20)
