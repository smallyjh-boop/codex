# Project status

## Current direction (December 2026)

Navidrome stays as the server. **Feishin 1.17.0** (unmodified upstream image,
GPL-3.0) is the main player on port 18091; Tempus is recommended on Android.
The self-made `web/` player stays on 18090 for comparison; the unbuilt Android
sources are on hold.

`tests/feishin.mjs` passes 18/18 (desktop and phone viewports) against real
Navidrome 0.65.0 with 52,994 songs: login, FLAC / ALAC / MP3 / WMA playback,
seeking in a transcoded song, `.lrc` lyrics. Play counts, favourites and staying
signed in after reload were checked separately. Not tested: a real QNAP, real
phones, APE/DSD files, Tempus.

The sections below describe the self-made player.

## Delivered

### Documentation

- Architecture and open-source baseline.
- MVP acceptance criteria.
- Deployment and security.
- Android implementation route.
- Risk register and prerequisites.

### Web / iOS first pass

- Responsive desktop and phone UI.
- Subsonic token authentication.
- Recent albums and album detail.
- Search, queue and browser media controls.
- PWA manifest and application shell cache.
- Same-origin nginx proxy for `/rest/*`.
- Automated end-to-end mobile browser test.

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

```json
{"result":"E2E_OK","albums":2,"playback":"Lights","search":"Sunrise","pwa":"controlled"}
```

The Web JavaScript passes syntax checks. All expected Web assets return HTTP
200 from the local preview server. The end-to-end test also requires a
controlled service worker, so the offline application shell is exercised.

The full regression suite also verifies authentication failures, persisted
server/username preferences, password non-persistence, mobile and desktop
layouts without horizontal overflow, queue controls, end-of-queue behavior,
logout cleanup, search empty states, and offline PWA shell startup.

### Verified against real Navidrome 0.65.0 (docker compose, not yet on QNAP)

Admin creation, scan, Web login, newest albums, playback, range seeking (206),
Chinese-title search, cover art, proxy surviving a Navidrome restart, and
server-side MP3 transcoding for formats the browser cannot decode (tested with
WMA) including seeking inside a transcoded stream via `timeOffset`.

### Library features

- Album wall with infinite scroll (60 per page) and six sort orders.
- Artists page: in-memory filter, rendered 300 rows at a time; artist detail
  with "play all".
- Optional remembered login: stores a salted token, never the password; logout
  or a rejected token clears it.
- Scrobbling: "now playing" on start, a play is counted after half the track
  or four minutes, so "most played / recently played" work.
- Quality setting: auto (original on LAN, 192 kbps elsewhere), original, 320,
  192, 128. Songs above the cap are transcoded to MP3; others stream as-is.
- Settings page: song count, last scan, admin-only "scan for new songs".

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
| Web: login to album wall | 85 ms |
| Web: open artists page / filter | 137 ms / 11 ms |
| Web: JS heap after browsing | 10 MB |

Library management, each followed by a quick scan: adding 1,000 songs (2.5 s),
editing a tag, deleting an album, and moving/renaming a folder all show up
correctly. A moved song keeps its ID and play count and has no duplicate.

## Known limitations

- `getArtists` returns every artist at once (~400 bytes each). Fine at 2,000;
  at 20,000+ artists it is several MB on first open of the artists page.
- Search returns the first 50 songs / 30 albums / 20 artists; no "more" paging.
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
