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
```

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
