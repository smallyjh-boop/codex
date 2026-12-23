# Automated checks

`player.mjs` drives the player in a browser against a mock Subsonic server, so it
needs no NAS or music files. It covers login, the song list and filters, bulk
selection, queue, playback and transcoding, phone layout, offline start, saved songs,
suggestions, playlists, music folders, music of the device without a NAS, and the
page's side of the Android app (`fake-phone.js` stands in for the phone).

```sh
npm install      # once, unless Playwright is already available
npm test
```

Set `CHROMIUM_EXECUTABLE` to use a specific Chrome/Chromium binary, and
`PLAYWRIGHT_PACKAGE` to load Playwright from a non-standard location.

## Pages for old e-readers

```sh
(cd ../tools && npm ci && node old-web.mjs /tmp/old)
WEB_ROOT=/tmp/old OLD_CHROME=path/to/chrome-61 node old-browser.mjs
```

Chrome 61 comes from the Chromium snapshots, `Linux_x64/488534`.

## Whole server

`server.mjs` checks the container from `deploy/`: first account, folders, CUE albums,
and that every song in a test library plays and jumps. It needs a new, empty server.
`cd ../server && go test .` checks the CUE reader.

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
