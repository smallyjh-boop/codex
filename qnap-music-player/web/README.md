# Web client

The Web client is dependency-free so it can run directly from nginx on the NAS.

## Features

- Subsonic password/token authentication.
- Recent albums, album detail and search.
- Persistent browser queue for the current page session.
- Media Session controls where the browser supports them.
- Responsive layout and PWA install metadata.
- Same-origin `/rest` proxy reduces CORS and mixed-content failures.

## Local preview

Serving the files alone is enough to inspect the login screen. A real library
requires the Docker Compose stack or a Subsonic server with CORS enabled.

```sh
docker compose up -d --build
```

## Security

- The password is kept in page memory only and is not persisted by the app.
- Authentication uses a random salt and MD5 token accepted by Subsonic.
- Never log the full authenticated URL.
- iOS storage does not guarantee persistent offline media. Offline downloads are
  an Android feature.
