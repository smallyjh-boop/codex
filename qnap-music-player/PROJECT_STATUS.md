# Project status

## Current direction (December 2026)

Navidrome stays as the server. The player in `web/` (port 18090) was rewritten
around **one list of all songs**: artist, genre, album and decade are filters on
that list, and any selection can be played, shuffled, queued or starred. There
are no album pages. Feishin remains as an optional compose profile, off by
default. Phones: `android-app/` on Android, the web page on iPhone; see
[04-手机客户端方案.md](04-手机客户端方案.md).

The browser downloads the whole song list once and caches it in IndexedDB, so
filtering, sorting and selecting never wait for the NAS. Measured with 52,994
songs against Navidrome 0.65.0 capped at 2 CPU / 2 GB, on a fast connection:

| Action | Time |
|---|---|
| First load of all songs (~4 MB compressed) | ~4 s |
| Opening again | ~0.3–0.4 s |
| Select all / sort | ~0.1 s or less |

Suggestions for 53,000 songs take about 0.3 s to work out. Opening again with that
library and a NAS 60 ms away went from 0.52 s to 0.29 s to a usable list, because
the page now opens from the cache and checks the NAS afterwards.

`tests/player.mjs` passes 126/126 against the mock server. FLAC, WMA, ALAC and MP3
playback and seeking were checked against real Navidrome.

The server is now one container (`server/` starts and wraps Navidrome). `tests/server.mjs`
passed with 35 test files in 29 formats (the APE, TAK and RealAudio samples were too
short to test jumping; a 36th file, an APE header without sound, does not play), a GBK CUE album, two folders and family
accounts; the data of the older two-container version carried over. Navidrome's own
pages and admin API are not reachable. The watch app was run in an Android emulator at
watch size: login, suggestions, saving 50 songs, and playing them with the NAS off.

Added since: suggestions ([06-智能推荐.md](06-智能推荐.md)), playlists stored in
Navidrome, several music folders, songs saved on the device, a PC app (`desktop/`),
a watch app (`android-app/wear`) and a demo page (`demo/`). Suggestions, playlists
and a second folder were also checked against real Navidrome 0.65.0.

Version 0.9.0 adds online lookups, lyrics, AI sorting, an equalizer, best copies of
each song, an e-ink mode and upgrades that install themselves, see
[09-核对歌词与升级.md](09-核对歌词与升级.md). `tests/player.mjs` passes 203/203;
`tests/old-browser.mjs` runs the pages for e-readers in Chrome 61. Music that is on the
phone, the PC or in the browser plays too, with or without a NAS, see
[10-本机音乐.md](10-本机音乐.md); the Android side was run in an emulator (Android 10):
finding, sorting and playing songs, a chosen folder, the equalizer, together with songs of
a mock server, and restarting. Upgrading, and going
back from a version that does not start, were run in a container with a stand-in for
GitHub. Apps signed by the server pass Google's `apksigner`. Not tested: a real NAS,
phone, watch or e-reader, and a real AI service.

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

- `android-app/`: the web player's screens with native background playback,
  lock-screen controls and automatic switching between home and Tailscale.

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

- Tailscale Serve from an iPhone.
- The PC app on Windows (tested on Linux).
- iOS background playback; the first pass deliberately uses Web.

## Next executable step

Try on real devices what was only tried here: AirPlay, DLNA, crossfade, Android Auto
and the PC app on Windows. The NAS, the phone, the watch and the e-reader are in daily use.

## Build order

1. Start `deploy/` on the NAS and verify the real library.
2. Open the Web address from LAN and Tailscale on iPhone.
3. Sign and build `android-app/`, then test it on a real phone.

## 2026-12-23: after the first run on the NAS

The NAS holds 48,024 songs; 43,131 have no genre and many have no artist, the names being only in the file names.
Done: no selection boxes until "多选", pages of 50/100/200, garbled Chinese tags shown correctly
(`web/text.js`), advertisements kept out of the genres, column heads aligned.
Stage 1 (`07-曲库整理.md`) and stage 2 (`08-设置中心.md`) are done. Next: (3) online matching, covers and
lyrics with a review list; (4) AI service. The owner wants rules and the usual methods of other programs first, and AI
only for categories that nothing else can settle, to keep the cost low.

Tested: `player.mjs` 152, desktop 17, demo 30, Go tests; a real container laid out like a NAS (links, folders without
permission, add/rename/switch off/remove, limits for an account, backup and restore); 53,004 songs (an existing
library upgraded, backup 157 MB in 0.2 s, on the development computer). `server.mjs` passes except for one sample that has no
sound. Not tested on the NAS.

## 0.9.2

- The owner's e-reader app stopped when music was started. Not reproduced: an emulator (Android 10, WebView 74, 128 MB per
  app, 48,000 songs) kept playing. Found on the way and fixed: starting a song took some 55 MB more memory for the queue,
  the place was written to storage every second and the buttons were redrawn every second. The app now notes why it stopped
  (设置 → App 升级, under the version). Waiting for the owner's report from the device.
- The NAS is looked for in the home network (port 18090); the Tailscale address still has to be typed.
- 清理重复: see `09-核对歌词与升级.md`; tested with a real container (moving, handing over favourites, counts and
  playlists, putting back, emptying). Folders added from `/share` are read-only.

## 0.9.3

- Menus as agreed with the owner: settings are one page of groups with a small page behind each line, see
  `08-设置中心.md`; favourites and disliked songs moved to 歌单; fewer buttons after ticking songs and on the player page.

## 0.9.4

- Spare copies can be cleared once a day (`follow` in `server/copies.go`), off by default: the best lossless and the best
  compressed file of each song stay. Tested with Go and page tests only, not in a container or on the NAS.
- The updater looked for releases in another repository, so no NAS got a new version by itself. Versions up to 0.9.3 have
  to be replaced by hand once; the old compose file also mounts the music read-only, so nothing could be cleared.

## 0.9.5

- The owner's e-reader still stops when music starts ("屡次停止运行"); the cause is not known. The app played by itself when
  opened, so it stopped again before anyone could read the reason. Now it opens quietly, shows the reason, and plays without
  float output, large stores and covers from then on (until the next version). Names in the app are no longer shortened, so
  that the reason can be read. Not tested on the device.

## 0.9.6

- Watch: a third way to the NAS, through the phone (`Relay.kt`, `Phone.kt`, `WatchListener.kt`): a web server inside the watch
  app hands each request to the phone over a Wearable channel, so playing, saving and searching stay the same.
- `Finder.kt` and `server/who.go`: a NAS with a new address is found again and has to prove itself before it gets the login.
- Tested: the relay with both ends in one process, the search with a false NAS beside the right one, the watch screens drawn on
  the computer. Not tested: real Bluetooth between a phone and a watch, and whether the phone keeps the app awake long enough.

## 0.9.7

- `server/pick.go` (`qnapPick`): the rules in `web/recommend.js` propose up to 200 songs, the model picks from them: today's list
  and three themes (once a day for each listener), one sentence, songs like this one, and what follows the queue. The rules
  answer when the model cannot.
- `ai.go`: artists under another name are joined (`names` in `ai.json`). `markDoubles` ignores this, so that a guess never moves
  a file.
- Tested with a pretended model only; how good a real one chooses is not known.

## 0.9.8

- Watch: the player is measured in parts of the screen (`PlayerScreen.place`), after a photo from a 40 mm watch showed it cut
  off; swipes change the song; the start page is made of tiles. Signs: Material Icons Round (Apache License 2.0).
- Drawn on the computer for 192, 203 and 225 dp, and the swipes sent to it there; not yet seen on a watch.

## 0.9.9

- Watch: `Screen` handles swipes itself; `SwipeDismissFrameLayout` gave up when the finger strayed a few pixels up or down.
- Watch: `Sound` (volume, outputs) and `SoundScreen`. For an output that is not the system's own choice the app sets
  ExoPlayer's preferred device and its own volume, because the system's volume belongs to the system's choice.
- Tried with pretended earphones on the computer; not yet on a watch.

## 0.9.10

- The owner's e-reader is a Moaan (MAS_EPD101_L61M101, 2 GB, a changed Android 8.1). It still stops; the cause is a guess: up to
  Android 9 the system stops an app whose notification its own status bar cannot draw. `Crashes.survive` catches that.
- After a stop an old system stays in `Crashes.bare`: no service or notification, MP3 from the NAS, the page drawn without the
  graphics chip. The reason comes on a native screen before the page, with the app's own lines of the system log.
- Tried on an Android 8.1 emulator (Chrome 69): lossless plays, a refused notification (`am crash`) no longer stops it, a
  crash in native code (`kill -SEGV`) is explained. Not tried on the e-reader.
- Without Google services the Wearable library put up a notification of its own; `WatchLink` now asks first.

## 0.9.11

- Songs page: “全部” folds the panel (`.app.whole`). Choices of one category add up, another category starts anew; `state.stack`
  brings back the narrowing.
- Clearing copies is on unless `manualClean` is set. `ai.doubtful` proposes pairs, the answers are in `ai.json` (`same`) and join
  groups in `markDoubles`. An artist the model guessed (`facts.Guess`) never decides about copies.
- `ai.again` asks again for what was missing or wrong, `faults` judges lists of songs. The limit went from 2 to 10 million tokens
  a month, also where the old default was stored.
- `web/mixes.js`: weekly playlists, marked in their comment (`qnap-music mix <monday> <number> <name>`); `qnapMix` switches them.
- Tested with a pretended model only; how good a real one answers is not known.

## 0.9.12

- `web/app.js`: `state.wall` shows tiles of artists or albums instead of songs (`library.tiles`), `opened()` is the one whose
  songs are listed, `state.trail` holds what “back” returns to. The side panel is only for 分类 and 目录 now.
- `server/bin.go`: files older than `binDays` (30) in the bin are deleted after `doubt` found nothing wrong with the one kept:
  ffprobe compares, ffmpeg decodes it to the end. Reasons are stored with the file (`doubt` in `recycled.json`).
- Tried with files made by ffmpeg; not on the owner's library.

## 0.9.13

- “全部” (`#show-all`) is the first choice in `#sorts`, no longer a tab. `.app.whole` is only for artists and albums.

## 0.9.14

- Every page file carries `X-Version`; an open page asks every 10 minutes and reloads when idle (end of `web/app.js`).

## 0.9.15

- `server/rename.go`, `web/names.js`: files are named “歌手 - 歌名” after the owner has seen the list; every round can be taken back.
- Navidrome 0.65.0 gives a file without a title tag a new id under a new name. So the new name is a hard link first, favourites, plays, playlists and edits are handed over, then the old name goes. `names.json` keeps the rounds, the agreed names (`pins`) and old id → new id (`moved`), which `rest()` follows.
- Run with the real Navidrome 0.65.0 and 402 made-up files, two accounts: stars, ratings, plays and a playlist were the same after renaming, after `kill -9` in the middle and a restart, and after taking it back. Not tried on the owner's library or on a NAS file system.

## 0.9.16

- `server/proof.go`: files are renamed by themselves (`manualNames` in settings.json switches it off). File name, tags and the internet have to agree; `askFile` in `ai.go` asks the model about the rest, and its answer needs one of the three behind it. The first 50 are a trial with a comparison of stars, ratings, plays and playlists for every account.
- `pin.Parts` keeps how a file was written before, because the rules learn from a folder which side of “A-B” is the artist.
- “有声书” is gone; the rules for 伴奏, 串烧 and styles are stricter, in `server/tidy.go` and `web/tidy.js` alike. Written from the rules and made-up names, not checked against the owner's library.
- Run with the real Navidrome 0.65.0, 403 made-up files and two accounts, with `kill -9` in the middle: nothing lost, all names back afterwards.
- Upgrades: the NAS looks every 15 minutes and installs after 8 quiet ones; `#upgrade-bar` stays in the app and in open pages until used or put off. Android still asks before it installs an app; the watch app has no upgrade of its own.

## 0.9.17

- `core/Installer.kt` gets newer apps from the NAS and hands them to Android; the watch does it in `UpgradeJob` while charging. Android 12+ needs no
  question (`UPDATE_PACKAGES_WITHOUT_USER_ACTION`), older ones ask.
- The owner's e-reader (changed Android 8.1) does not upgrade in place, nor does another app that uses the same way. The old code stopped at
  `canRequestPackageInstalls`, before the installer was ever opened, and said nothing when the settings page was missing. That this is the cause is a guess.
  Tried on an Android 8.1 emulator: 0.9.17 to 0.9.18 through the installer, permission asked there; the browser gets the file's address. `Upgrade.report` shows on the settings page what the device has for installing.
- Android asks before a self-upgrade until the app is allowed to install apps (`Installer.alone`). Tried on an Android 13 emulator (no watch): once
  allowed, `UpgradeJob` went from 0.9.17 to 0.9.18 with nobody there; without it the session waits for a yes.

## 0.9.18

- Tried with real releases: 0.9.10 run outside a container, `update-now`, came up as 0.9.17 with the new page. With `WEB_DIR` set for the first program
  the page stayed old, because Go takes the first of two equal variables; a downloaded version now uses the `web` folder beside itself (`webFolder`).

## 0.9.19

- `web/more.js` (menu of one song, sleep timer, order of the queue, swipes), `web/import.js` (a list of names becomes songs).
- Sleep timer: the page counts in a browser (`Player.setSleep`), `Engine.setSleep` in the Android app, because the page sleeps with the screen off. The end of a
  song is ExoPlayer's `pauseAtEndOfMediaItems`. In `state()`, `sleep` is seconds left, -1 for the end of the song, 0 for none. The watch has no button for it yet.
- Left out on purpose: loudness levelling (31,000 songs would have to be measured), casting, Android Auto, crossfade. All came later, see 0.9.22 and 0.9.26.
- Sleep timer tried on an Android 8.1 emulator (Chrome 69): stops after its minute with the screen off, stops at the end of the song, and “play” then goes on
  with the next one. Swiping, dragging and the lock screen of an iPhone were only tried in a browser on the computer.

## 0.9.20

- `server/changes.go`, `updateSongs` in `web/library.js`: songs are in 2048 groups by a hash of their id; the page sends one mark per group and gets the groups
  that differ. The NAS keeps nothing per page. The first load of a new device still goes page by page (`downloadSongs`), as with an older NAS.
- `server/art.go`, `web/covers.js`: Navidrome 0.65 names a cover for every song until its own background check is done, and answers with its blue record.
  `artOf` gives such songs an id "qc-<song>~<its id>"; with `none=1` the NAS says 404 and the page draws one, without it a PNG comes.
- Tried with the real Navidrome 0.65.0 and 30,005 made-up songs: 1.3 s and 17 KB when nothing changed, 113 KB after 40 songs were played. Not tried on a NAS.

## 0.9.21

- `server/place.go` (`qnapPlace`), `web/place.js`, `Places.kt`: a device tells the NAS its queue (200 songs around the current one) ten seconds into a song,
  and its place when it stops, is wound, or every 60 s (watch 180 s); in between the NAS reckons from the clock. Kept in `qnap/places.json` by account.
- Only the device used last is offered, and only if it is not the one that asks. The Android app tells it from `Engine.kt`, because its page sleeps.
- People who share one account see each other's place; that is what "不用了" and the setting are for.
- Tried with the real Navidrome between two browsers, the watch with a made-up NAS. Not tried on real devices.

## 0.9.28

- `failed.go`, `convert.go`: MP3 files whose tag claims to be longer than the file are opened past the tag (`forced`, `inputOf`), everywhere
  FFmpeg opens a song. "cut" is only said when the file says how long it is, or when there is something else than music in it (`allMusic`).
  `cause` tells why there is no sound. From issue 38: two unreadable MP3s and one with 17% of its length; the files themselves were not seen.

## 0.9.27

- `server/airplay.go`, `server/airfind.go`: the NAS sends the sound itself (ALAC, not compressed, 44.1/16) to AirPlay 1 and 2 devices. For
  `cast.go` such a device answers the same orders as a DLNA one, so queue, repeat, sleep and the page did not change. AirPlay 2 uses the
  transient pairing (code 3939) and NTP; if that fails the older protocol is tried. No passwords, no codes, no multi-room.
- Found by multicast DNS. Apps pass the raw answers on (`mdns|address|packet`), because a container may not hear them.
- The device asks back on UDP 18093 (time) and 18094 (lost packets). The first packet goes out from there, which normally opens the way back
  into a container; `deploy/docker-compose.yml` publishes them too for new installations.
- PC app: part of every release (`qnap-music-pc.zip`), upgrades itself from the NAS with signed packages, see `desktop/README.md`.
- Tried: shairport-sync 3.3 (AirPlay 1) and its current development version (AirPlay 2, with NTP added for the test): clean sound, seek, pause, volume, next song.
  Also from behind a masquerading network like that of a container, without published ports.
  `airplay_test.go` compares every bit. Not tried: a real HomePod, Apple TV or television, and a real Windows.

## 0.9.26

- `server/cast.go` (`qnapCast`), `web/cast.js`: the NAS is the DLNA controller, so nothing depends on the phone. It looks for devices itself; phone and PC
  apps help (`Televisions.kt`, `desktop/network.js`) because a container may not hear the answers. Media goes out under `/cast/<secret>/` without a login.
  Only private IPv4 addresses are spoken to. One session per account. No Chromecast.
- Crossfade: two players for a few seconds, in `web/player.js` and in `Engine.kt`. If the next song is not ready in time it follows without one.
- `Shelves.kt`, `PlaybackService.kt`: Android Auto. Only cars, assistants and trusted apps may browse.
- `server/heard.go` (`qnapHeard`): played and skipped songs of all devices, by account.
- Tried: casting with gmediarender (24/96 FLAC, DSD, MP3, AC3) including seek, pause, volume and going on to the next; browsing, playing and
  crossfade of the Android part with Robolectric. Not tried with a real television, car or phone.

## 0.9.25

Lossless conversion keeps up to 8 channels; 5.1 WavPack, 5.1(side) DTS and 7.1 WAV with
different noise in each channel came out identical. Not tried on a real 5.1 system.

## 0.9.24

72 lossless files of white noise (9 containers, 16 and 24 bit, 44.1 to 192 kHz) came out
identical. Resampling (DSD, above 192 kHz) uses a longer filter: tones above the new limit
fell from -78 dB (DSD) and -32 dB (384 kHz) to the -90 dB the measurement can show.

## 0.9.23

`server/convert.go` sends what a device cannot decode as FLAC (`format=lossless`, with
`whole=1` as a finished file for saving) when the quality is "original"; players fall
back to MP3. Compared sample by sample with the originals: 11 files (APE, WavPack, TTA,
ALAC, AIFF, WAV, W64, CAF, MKA; up to 24/192) came out identical. Chromium played all
intact samples of about 60 kinds from the real server. Not playable: OptimFROG, files
locked by shops (ncm, qmc, kgm, mflac, mgg, kwm), SACD images, and one tiny DST sample.
`server/failed.go` keeps the songs that players skipped, decodes them to find out why,
and plays another good copy. iPhone and real phones were not tried.

## 0.9.22

- `server/loud.go` (`qnapLoudness`): measures songs with ffmpeg's ebur128 when a player asks, one at a time, at most the first ten minutes; kept in `qnap/loud.json`
  with the size of the file. Tags with ReplayGain are not used.
- `web/loudness.js`, `Loudness.kt`: target -16 LUFS, only down. A song not measured yet counts as -10; the volume then moves within a second.
  It is not part of the song list, because that would send songs again (see 0.9.20).
- On iPhones `audio.volume` does nothing, so there it works through the equalizer's Web Audio only. Not tried on real devices.
