# Web player

Plain JavaScript modules served by `../server`; no build step.

| File | Role |
|---|---|
| `api.js` | Subsonic client |
| `library.js` | Song list in memory: filters, sorting, category counts, IndexedDB cache |
| `player.js` | Queue, audio element, transcoding, media keys |
| `app.js` | Screen |

The server passes `/rest` to Navidrome on the same origin.

The password is never stored. "Stay signed in" keeps a salted token until logout;
the cached song list is also removed on logout. Never log full request URLs: they
contain the token.
