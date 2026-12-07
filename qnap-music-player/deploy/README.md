# Deployment

## Target

Validated target: QNAP TS-453D, Intel Celeron J4125 (x86_64), QTS 5.211.3683.
Use the Linux `amd64` container variant. The QTS version alone does not confirm
that Container Station is installed or that its Docker runtime is healthy.

## 1. Prepare

Copy the environment template and edit absolute NAS paths:

```sh
cp .env.example .env
```

Confirm the music files are readable by the configured UID/GID. The music mount
is read-only. Navidrome writes its database under `DATA_DIR`.

## 2. Start

```sh
docker compose up -d --build
```

Open:

```text
http://NAS-LAN-IP:8080
```

The Web page proxies `/rest/*` to Navidrome, so it uses one origin and does not
depend on browser CORS configuration.

Create the Navidrome administrator account on first visit. Create a separate
listener account for phones when available.

## 3. Android endpoint

The Android client may connect directly to:

```text
http://NAS-LAN-IP:4533
```

For remote use, publish the Web port through Tailscale Serve and use that HTTPS
origin. The Web proxy also forwards Subsonic requests:

```text
https://nas-name.tailnet-name.ts.net
```

## 4. Tailscale Serve

After confirming local access:

```sh
tailscale serve --bg 8080
tailscale serve status
```

Use the generated HTTPS URL from a phone outside the LAN. Do not expose the QNAP
administration UI or a Navidrome API port directly to the public Internet.

## 5. Upgrade

1. Back up `DATA_DIR`.
2. Pin a tested Navidrome image tag or digest.
3. Run `docker compose pull` and `docker compose up -d`.
4. Test login, search, cover art, range seeking and remote playback.
5. Roll back to the previous image if any playback invariant fails.
