# Automated checks

The mock Subsonic server does not need a NAS or music files. It verifies:

- Login and token-style Subsonic authentication.
- Recent album list and album detail.
- Queue playback and audio progress.
- Search.
- Mobile login layout and browser runtime errors.

Run the end-to-end test using the bundled Playwright runtime:

```powershell
$env:PLAYWRIGHT_PACKAGE='C:\Users\Administrator\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\node_modules\playwright\index.js'
$env:CHROMIUM_EXECUTABLE='C:\Users\Administrator\AppData\Local\ms-playwright\chromium-1255\chrome-win64\chrome.exe'
node e2e.mjs
```

Run the full regression suite:

```powershell
node regression.mjs
```

The regression suite covers authentication failures, refresh behavior,
responsive layouts, playback controls, queue boundaries, search empty states,
logout, PWA control, and offline shell startup.

If Playwright's expected Chromium version is unavailable:

```powershell
$env:CHROMIUM_EXECUTABLE='C:\Users\Administrator\AppData\Local\ms-playwright\chromium-1255\chrome-win64\chrome.exe'
```

Last result:

```json
{"result":"E2E_OK","albums":2,"playback":"Lights","search":"Sunrise","pwa":"controlled"}
```
