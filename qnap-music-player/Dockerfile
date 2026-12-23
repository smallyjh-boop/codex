# QNAP Music, the whole server in one image.
FROM golang:1.24-alpine AS build
WORKDIR /src
COPY server/ .
COPY VERSION /VERSION
RUN CGO_ENABLED=0 go build -mod=vendor -trimpath -ldflags="-s -w -X main.version=$(cat /VERSION)" -o /qnap-music .

# Navidrome (GPL-3.0) keeps the library; its image also brings ffmpeg.
FROM deluan/navidrome:0.65.0
COPY --from=build /qnap-music /app/qnap-music
COPY web/ /web/
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=10s --start-period=60s CMD wget -qO- http://127.0.0.1:8080/server/health || exit 1
ENTRYPOINT ["/app/qnap-music"]
