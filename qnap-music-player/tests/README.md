# Automated checks

The mock Subsonic server does not need a NAS or music files. It verifies:

- Login and token-style Subsonic authentication.
- Recent album list and album detail.
- Queue playback and audio progress.
- Search.
- Mobile login layout and browser runtime errors.

Run from any directory (Playwright must be installed, `npm install` here):

```sh
node e2e.mjs
node regression.mjs
node features.mjs     # browsing, paging, remembered login, scrobble, quality, scan
```

`npm test` runs all three.

Set `CHROMIUM_EXECUTABLE` only to use a specific Chrome/Chromium binary, and
`PLAYWRIGHT_PACKAGE` only to load Playwright from a non-standard location.

The mock answers `getAlbumList2?type=recent` with an empty list, like a fresh
Navidrome, so the home page must request `type=newest`.

The regression suite covers authentication failures, refresh behavior,
responsive layouts, playback controls, queue boundaries, search empty states,
logout, PWA control, and offline shell startup.

Last result:

```json
{"result":"E2E_OK","albums":2,"playback":"Lights","search":"Sunrise","pwa":"controlled"}
```

## Feishin test

Runs against a live deployment and an album you choose:

```sh
FEISHIN_URL=http://NAS-IP:18091 NAV_USER=... NAV_PASS=... ALBUM="album name" node feishin.mjs
```

## Large-library test (`scale/`)

Generates a synthetic library (default 52,000 songs), then measures scan time,
API latency and library management (add, retag, delete, move, full rescan).
Run it against a **separate** Navidrome whose music folder is the generated
directory, never your real collection: `manage_test.py` edits files and
refuses to run unless the folder contains the marker `gen_library.py` writes.

```sh
cd scale
ffmpeg -f lavfi -i sine=duration=3 -ac 1 -b:a 64k -id3v2_version 0 -write_xing 0 base.mp3
python3 gen_library.py /share/Container/scale-test/music base.mp3 52000
# start a second compose project with MUSIC_DIR pointing there, create admin, then:
export NAV_URL=http://NAS-IP:18091 NAV_USER=admin NAV_PASS=...
python3 bench_api.py
python3 manage_test.py /share/Container/scale-test/music base.mp3
```
