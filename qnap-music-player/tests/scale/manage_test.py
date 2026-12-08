"""Library management checks on a *synthetic* library made by gen_library.py.

python3 manage_test.py MUSIC_DIR BASE.mp3

It adds, edits, deletes and moves files under MUSIC_DIR and rescans after each
step. Never point it at a real music collection.
"""
import os, shutil, sys, time
from common import MARKER, q, scan, songs, write_mp3

if __name__ == "__main__":
    music, base = sys.argv[1], open(sys.argv[2], "rb").read()
    if not os.path.exists(os.path.join(music, MARKER)):
        sys.exit(f"{music} has no {MARKER}: not a gen_library.py library, refusing to modify it.")
    failures = 0

    def report(name, ok, detail=""):
        global failures
        failures += not ok
        print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))

    def titled(title):
        return [s for s in songs(title) if s["title"] == title]

    seconds, start = scan()
    report("quick scan, nothing changed", True, f"{seconds:.1f}s, {start} songs")

    # A played song, to check that a move keeps its identity and history.
    victim = next(s for s in songs("Vol.77") if s["album"].endswith(" Vol.77"))
    q("scrobble", id=victim["id"], submission="true")
    plays = q("getSong", id=victim["id"])["song"].get("playCount", 0)

    root = os.path.join(music, "_scale_test")
    for a in range(100):
        for t in range(1, 11):
            write_mp3(f"{root}/新歌手 New Artist {a % 10}/新专辑 New Album {a}/{t:02d}.mp3", base,
                      f"新增歌曲 Added {a}-{t}", f"新歌手 New Artist {a % 10}", f"新专辑 New Album {a}", t)
    seconds, count = scan()
    newest = q("getAlbumList2", type="newest", size=60)["albumList2"]["album"]
    report("add 1,000 songs", count == start + 1000, f"{seconds:.1f}s, {count} songs")
    report("new albums lead 'newest'", all("New Album" in a["name"] for a in newest[:30]))
    report("new song searchable", len(titled("新增歌曲 Added 57-3")) == 1)

    path = f"{root}/新歌手 New Artist 5/新专辑 New Album 5/04.mp3"
    write_mp3(path, base, "改名测试 Retitled", "新歌手 New Artist 5", "新专辑 New Album 5", 4)
    os.utime(path, (time.time() + 5, time.time() + 5))
    seconds, count = scan()
    report("edited title found", len(titled("改名测试 Retitled")) == 1, f"{seconds:.1f}s")
    report("old title gone", not titled("新增歌曲 Added 5-4"))

    shutil.rmtree(f"{root}/新歌手 New Artist 9/新专辑 New Album 99")
    seconds, count = scan()
    report("delete a 10-song album", count == start + 990, f"{seconds:.1f}s, {count} songs")
    report("deleted song not found", not titled("新增歌曲 Added 99-1"))

    # Find the played song's folder on disk (API paths are virtual).
    folder = next(os.path.join(r, d) for r, ds, _ in os.walk(music) for d in ds if d.endswith(" Vol.77"))
    shutil.move(folder, os.path.join(root, "整理后 Reorganized", "Vol.77 改名后"))
    seconds, count = scan()
    moved = [s for s in songs(victim["title"]) if s["album"].endswith(" Vol.77")]
    after = q("getSong", id=victim["id"])["song"].get("playCount", 0)
    report("move/rename folder: no loss, no duplicate", len(moved) == 1 and count == start + 990,
           f"{seconds:.1f}s, {count} songs")
    report("move keeps song ID and play count", moved[0]["id"] == victim["id"] and after == plays >= 1,
           f"plays {plays} -> {after}")

    seconds, count = scan(full=True)
    report("full rescan", count == start + 990, f"{seconds:.1f}s, {count} songs")
    print("RESULT:", "OK" if not failures else f"{failures} FAILED")
    sys.exit(1 if failures else 0)
