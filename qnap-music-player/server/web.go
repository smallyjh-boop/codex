package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

type page struct {
	kind, tag    string
	body, zipped []byte
}

// loadWeb keeps the player's few files in memory, also compressed.
func loadWeb(dir string) (http.Handler, error) {
	names, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	mime.AddExtensionType(".webmanifest", "application/manifest+json")
	mime.AddExtensionType(".js", "text/javascript; charset=utf-8")
	pages := map[string]page{}
	for _, name := range names {
		kind := mime.TypeByExtension(filepath.Ext(name.Name()))
		if name.IsDir() || kind == "" || strings.HasPrefix(name.Name(), ".") {
			continue
		}
		body, err := os.ReadFile(filepath.Join(dir, name.Name()))
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(body)
		item := page{kind: kind, tag: `"` + hex.EncodeToString(sum[:8]) + `"`, body: body}
		if !strings.HasPrefix(kind, "image/png") {
			var zipped bytes.Buffer
			writer, _ := gzip.NewWriterLevel(&zipped, gzip.BestCompression)
			writer.Write(body)
			writer.Close()
			item.zipped = zipped.Bytes()
		}
		pages["/"+name.Name()] = item
	}
	pages["/"] = pages["/index.html"]
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		item, ok := pages[r.URL.Path]
		if !ok || len(item.body) == 0 {
			http.NotFound(w, r)
			return
		}
		header := w.Header()
		header.Set("Content-Type", item.kind)
		header.Set("Cache-Control", "no-cache")
		header.Set("ETag", item.tag)
		header.Set("X-Version", version) // pages that stay open notice an upgrade
		header.Set("Vary", "Accept-Encoding")
		header.Set("X-Content-Type-Options", "nosniff")
		if r.Header.Get("If-None-Match") == item.tag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if item.zipped != nil && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			header.Set("Content-Encoding", "gzip")
			w.Write(item.zipped)
			return
		}
		w.Write(item.body)
	}), nil
}
