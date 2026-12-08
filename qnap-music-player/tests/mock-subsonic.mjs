import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../web");
const albums = [
  {
    id: "album-1",
    name: "Night Drive",
    artist: "Test Artist",
    coverArt: "cover-1",
    songCount: 2,
    year: 2026
  },
  {
    id: "album-2",
    name: "Morning Light",
    artist: "Second Artist",
    coverArt: "cover-2",
    songCount: 1,
    year: 2025
  }
];

const songs = {
  "album-1": [
    { id: "song-1", title: "Lights", artist: "Test Artist", album: "Night Drive", coverArt: "cover-1", duration: 1, bitRate: 320 },
    { id: "song-2", title: "Road", artist: "Test Artist", album: "Night Drive", coverArt: "cover-1", duration: 1, bitRate: 96 }
  ],
  "album-2": [
    { id: "song-3", title: "Sunrise", artist: "Second Artist", album: "Morning Light", coverArt: "cover-2", duration: 1 }
  ],
  // Only reachable through search, so album counts stay unchanged.
  formats: [
    // A format no browser decodes: must be requested as format=mp3 up front.
    { id: "song-ape", title: "Lossless Ape", artist: "Format Artist", contentType: "audio/ape", suffix: "ape", duration: 60 },
    // Claims a playable type but the original bytes fail: must retry transcoded.
    { id: "song-broken", title: "Broken Original", artist: "Format Artist", contentType: "audio/mpeg", suffix: "mp3", duration: 60 }
  ]
};

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json"
};

function subsonic(res, body) {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ "subsonic-response": { status: "ok", version: "1.16.1", ...body } }));
}

function wav() {
  const sampleRate = 8000;
  const samples = sampleRate;
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 220) * 600), 44 + index * 2);
  }
  return buffer;
}

const PASSWORD = "demo";
const md5 = (value) => crypto.createHash("md5").update(value).digest("hex");

// extraAlbums: pad the library to exercise paging of large collections.
export function startMockSubsonic(port = 4174, { extraAlbums = 0 } = {}) {
  const library = albums.concat(
    Array.from({ length: extraAlbums }, (_, index) => ({
      id: `bulk-${index}`,
      name: `Bulk Album ${String(index).padStart(4, "0")}`,
      artist: "Bulk Artist",
      artistId: "artist-bulk",
      songCount: 0
    }))
  );
  const artists = [
    { id: "artist-1", name: "Test Artist", albumCount: 1, album: [albums[0]] },
    { id: "artist-2", name: "Second Artist", albumCount: 1, album: [albums[1]] },
    ...Array.from({ length: 650 }, (_, index) => ({
      id: `artist-x${index}`,
      name: `歌手 ${String(index).padStart(3, "0")}`,
      albumCount: 0,
      album: []
    }))
  ];
  const scanStatus = { scanning: false, count: 3, lastScan: "2026-12-01T00:00:00Z" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith("/rest/")) {
      const salt = url.searchParams.get("s") || "";
      if (
        url.searchParams.get("u") !== "demo" ||
        url.searchParams.get("t") !== md5(PASSWORD + salt)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          "subsonic-response": { status: "failed", version: "1.16.1", error: { code: 40, message: "Wrong username or password" } }
        }));
      }
      const method = url.pathname.split("/").pop().replace(/\.view$/, "");
      server.requests.push({ method, ...Object.fromEntries(url.searchParams) });
      if (method === "ping") return subsonic(res, { type: "mock", serverVersion: "1.0" });
      if (method === "getAlbumList2") {
        // Like a fresh Navidrome: nothing has been played yet.
        const type = url.searchParams.get("type");
        const size = Number(url.searchParams.get("size") || 10);
        const offset = Number(url.searchParams.get("offset") || 0);
        const list = type === "recent" ? [] : library.slice(offset, offset + size);
        return subsonic(res, { albumList2: { album: list } });
      }
      if (method === "getArtists") {
        return subsonic(res, {
          artists: { index: [{ name: "#", artist: artists.map(({ album, ...artist }) => artist) }] }
        });
      }
      if (method === "getArtist") {
        return subsonic(res, { artist: artists.find((entry) => entry.id === url.searchParams.get("id")) });
      }
      if (method === "scrobble") return subsonic(res, {});
      if (method === "getScanStatus") return subsonic(res, { scanStatus });
      if (method === "startScan") {
        scanStatus.count += 1;
        return subsonic(res, { scanStatus });
      }
      if (method === "getAlbum") {
        const album = library.find((entry) => entry.id === url.searchParams.get("id"));
        return subsonic(res, { album: { ...album, song: songs[album.id] || [] } });
      }
      if (method === "search3") {
        const query = (url.searchParams.get("query") || "").toLowerCase();
        const allSongs = Object.values(songs).flat().filter((song) =>
          `${song.title} ${song.artist}`.toLowerCase().includes(query)
        );
        return subsonic(res, {
          searchResult3: {
            song: allSongs,
            album: albums.filter((album) => album.name.toLowerCase().includes(query)),
            artist: []
          }
        });
      }
      if (method === "stream") {
        server.streamRequests.push(Object.fromEntries(url.searchParams));
        const transcoded = url.searchParams.get("format") === "mp3";
        if (url.searchParams.get("id") === "song-ape" && !transcoded) {
          res.writeHead(200, { "Content-Type": "audio/ape" });
          return res.end(Buffer.from("MAC not decodable"));
        }
        if (url.searchParams.get("id") === "song-broken" && !transcoded) {
          res.writeHead(200, { "Content-Type": "audio/mpeg" });
          return res.end(Buffer.alloc(512, 7));
        }
        const audio = wav();
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": audio.length,
          "Accept-Ranges": "bytes"
        });
        return res.end(audio);
      }
      if (method === "getCoverArt") {
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(root, "icon.svg")));
      }
      return subsonic(res, {});
    }

    const filePath = path.resolve(root, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (!filePath.startsWith(root)) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404);
        return res.end("Not found");
      }
      res.writeHead(200, {
        "Content-Type": mime[path.extname(filePath)] || "application/octet-stream",
        "Cache-Control": "no-store"
      });
      res.end(data);
    });
  });
  server.streamRequests = [];
  server.requests = [];
  server.listen(port, "127.0.0.1");
  return server;
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  startMockSubsonic();
  console.log("MOCK_READY=http://127.0.0.1:4174");
}
