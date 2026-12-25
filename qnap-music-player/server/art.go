package main

// Covers. Navidrome names a cover for every song and answers with its own blue
// record when there is none, so whether a song has one shows only then. After
// that comes the one found on the internet, and in the end a drawn one.

import (
	"bytes"
	"hash/fnv"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
)

const (
	coverMark = "qc-" // then the id of the song, "~" and Navidrome's own name for the cover
	artMark   = "~"
)

// artOf is the name of the cover given to players.
func artOf(id, art string, fact facts, stray bool) string {
	if strings.HasPrefix(art, "mf-") { // in the file itself
		return art
	}
	if stray { // songs without an album share one, with the cover of any of them
		return coverMark + id
	}
	if art == "" || fact.Cover {
		return coverMark + id + artMark + art
	}
	return art
}

type artwork struct {
	mu    sync.Mutex
	blank []byte // the blue record
}

func (a *artwork) none(s *server, query url.Values) []byte {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.blank == nil {
		got := s.art(query, "", "")
		if got.code == http.StatusOK && strings.HasPrefix(got.head.Get("Content-Type"), "image/") {
			a.blank = bytes.Clone(got.body.Bytes())
		}
	}
	return a.blank
}

func (s *server) art(query url.Values, id, size string) *recorder {
	ask := url.Values{}
	for key, value := range query {
		ask[key] = value
	}
	if id != "" {
		ask.Set("id", id)
	}
	if size != "" {
		ask.Set("size", size)
	}
	got := &recorder{head: http.Header{}, code: http.StatusOK}
	request, err := http.NewRequest("GET", "/rest/getCoverArt.view?"+ask.Encode(), nil)
	if err == nil {
		s.nav.proxy.ServeHTTP(got, request)
	}
	return got
}

func (s *server) cover(w http.ResponseWriter, r *http.Request) {
	query := credentials(r)
	id, size := r.Form.Get("id"), r.Form.Get("size")
	song, art := "", id
	if rest, ours := strings.CutPrefix(id, coverMark); ours {
		song, art, _ = strings.Cut(rest, artMark)
	}
	if !s.nav.allowed(query) {
		http.NotFound(w, r)
		return
	}
	if art != "" {
		got := s.art(query, art, size)
		picture := got.code == http.StatusOK && strings.HasPrefix(got.head.Get("Content-Type"), "image/")
		if picture && !bytes.Equal(got.body.Bytes(), s.artwork.none(s, query)) {
			head := w.Header()
			for key, values := range got.head {
				head[key] = values
			}
			w.Write(got.body.Bytes())
			return
		}
	}
	if song != "" && s.webCover(w, r, song) {
		return
	}
	// The page draws one with the name of the song; others get a picture.
	w.Header().Set("Cache-Control", "private, max-age=86400")
	if r.Form.Get("none") != "" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Write(draw(first(song, art)))
}

// draw makes a record in a colour of its own, for the lock screen and the watch.
func draw(name string) []byte {
	sum := fnv.New32a()
	sum.Write([]byte(name))
	hue := float64(sum.Sum32()%360) / 60
	shade := func(light float64) color.RGBA {
		part := func(shift float64) uint8 {
			k := math.Mod(shift+hue*2, 12)
			return uint8(255 * (light - 0.45*math.Min(light, 1-light)*math.Max(-1, math.Min(math.Min(k-3, 9-k), 1))))
		}
		return color.RGBA{part(0), part(8), part(4), 255}
	}
	const size = 300
	colours := color.Palette{}
	for i := range 32 {
		colours = append(colours, shade(0.46-0.24*float64(i)/31))
	}
	colours = append(colours, shade(0.12), shade(0.8))
	picture := image.NewPaletted(image.Rect(0, 0, size, size), colours)
	for y := range size {
		for x := range size {
			at := uint8((x + y) * 31 / (2 * size))
			switch far := math.Hypot(float64(x-size/2), float64(y-size/2)); {
			case far < 8:
				at = 32
			case far < 34:
				at = 33
			case far < 100:
				at = 32
			}
			picture.SetColorIndex(x, y, at)
		}
	}
	var out bytes.Buffer
	png.Encode(&out, picture)
	return out.Bytes()
}
