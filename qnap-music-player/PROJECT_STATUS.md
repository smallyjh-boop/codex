# Project status

## Current direction (December 2026)

Navidrome stays as the server. The player in `web/` (port 18090) was rewritten
around **one list of all songs**: artist, genre, album and decade are filters on
that list, and any selection can be played, shuffled, queued or starred. There
are no album pages. Feishin remains as an optional compose profile, off by
default. The unbuilt Android sources are on hold; Tempus is suggested instead.

The browser downloads the whole song list once and caches it in IndexedDB, so
filtering, sorting and selecting never wait for the NAS. Measured with 52,994
songs against Navidrome 0.65.0 capped at 2 CPU / 2 GB, on a fast connection:

| Action | Time |
|---|---|
| First load of all songs (~4 MB compressed) | ~4 s |
| Opening again | ~0.3–0.4 s |
| Select all / sort | ~0.1 s or less |

`tests/player.mjs` passes 57/57 against the mock server. FLAC, WMA, ALAC and MP3
playback and seeking were checked against real Navidrome.

Not in this player: lyrics, playlists, browsing by folder.

## Delivered

### Documentation

- Architecture and open-source baseline.
- MVP acceptance criteria.
- Deployment and security.
- Android implementation route.
- Risk register and prerequisites.

### NAS deployment

- Docker Compose with Navidrome.
- Target hardware: TS-453D, Intel J4125, QTS 5.211.3683.
- Read-only music mount.
- Persistent data directory.
- Web client container.
- Tailscale Serve instructions.

### Android

- Native WebView shell source.
- Flutter native client source with login, library, album, search, playback
  service and sequential download implementation.

## Verified here

### Verified against real Navidrome 0.65.0 (docker compose, not yet on QNAP)

Admin creation, scan, Web login, newest albums, playback, range seeking (206),
Chinese-title search, cover art, proxy surviving a Navidrome restart, and
server-side MP3 transcoding for formats the browser cannot decode (tested with
WMA) including seeking inside a transcoded stream via `timeOffset`.

### Large library: 52,000 songs (synthetic, Navidrome capped at 2 CPU / 2 GB)

See `tests/scale/`. Files are tiny generated MP3s, so scan times here measure
Navidrome's own work, not HDD reads; a real library on QNAP disks scans slower.

| Measurement | Result |
|---|---|
| First full scan | ~2 min, peak ~180 MB RAM |
| Quick scan, nothing changed | ~1 s |
| Idle memory after scans | ~185–225 MB |
| Album page (any sort, any offset) | 11–17 ms |
| All artists (2,000) | 63 ms, 789 KB |
| Search | 9–98 ms (slowest: no hits) |

Library management, each followed by a quick scan: adding 1,000 songs (2.5 s),
editing a tag, deleting an album, and moving/renaming a folder all show up
correctly. A moved song keeps its ID and play count and has no duplicate.

## Known limitations

- The full list is held in browser memory; far beyond 50,000 songs is untested.
- The API `path` is virtual (built from tags), not the file's location on disk.

## Not verified here

- Docker deployment on the user's NAS.
- Navidrome against the real music library.
- Tailscale Serve from an iPhone.
- Android APK compilation, because Flutter/Android SDK are absent.
- iOS background playback; the first pass deliberately uses Web.
- DSD/APE transcoding with real files.

## Next executable step

Deploy `deploy/docker-compose.yml` on the NAS with the actual music path, then
open the Web player from LAN. If it scans and plays correctly, build the
Android shell or Flutter client on a machine with JDK 17 and Android SDK 35.

## Build order

1. Start `deploy/` on the NAS and verify the real library.
2. Open the Web address from LAN and Tailscale on iPhone.
3. Build `android-shell/` when only immediate Web validation is needed.
4. Generate Flutter platform files, run `build_runner`, and build `android/`.
