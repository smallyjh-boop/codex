package main

// How loud songs are, so that players can make them equally loud. A song is
// measured when a player asks, which it does a few songs ahead: going through
// the whole library would keep the disks busy for days.

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	loudAtOnce  = 10  // songs in one question
	loudSeconds = 600 // of a long recording
)

type loud struct {
	Level float64 `json:"l"` // LUFS
	Size  int64   `json:"s"` // of the file then
}

type loudness struct {
	file    string
	measure func(ctx context.Context, piece cut) (float64, error)

	turn sync.Mutex // one song at a time

	mu     sync.Mutex
	loaded bool
	list   map[string]loud
	bad    map[string]bool // cannot be measured; tried again after a restart
}

func (l *loudness) known(id string, size int64) (float64, bool, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.loaded {
		l.loaded, l.list, l.bad = true, map[string]loud{}, map[string]bool{}
		if raw, err := os.ReadFile(l.file); err == nil && (json.Unmarshal(raw, &l.list) != nil || l.list == nil) {
			l.list = map[string]loud{}
		}
	}
	one, ok := l.list[id]
	return one.Level, ok && one.Size == size, l.bad[id]
}

// of says how loud a song is. What was begun is finished and kept, also when
// the player has gone meanwhile.
func (l *loudness) of(id string, size int64, piece cut) (float64, bool) {
	if level, ok, bad := l.known(id, size); ok || bad {
		return level, ok
	}
	l.turn.Lock()
	defer l.turn.Unlock()
	if level, ok, bad := l.known(id, size); ok || bad {
		return level, ok
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	level, err := l.measure(ctx, piece)
	l.mu.Lock()
	defer l.mu.Unlock()
	if err != nil {
		l.bad[id] = true
		log.Printf("量不出响度：%s：%v", piece.audio, err)
		return 0, false
	}
	l.list[id] = loud{level, size}
	if err := writeFile(l.file, l.list); err != nil {
		log.Print("响度存不了：", err)
	}
	return level, true
}

var integrated = regexp.MustCompile(`I:\s+(-?[\d.]+|-inf|nan) LUFS`)

func measureLoudness(ctx context.Context, piece cut) (float64, error) {
	length := float64(loudSeconds)
	if piece.end > 0 {
		length = min(length, math.Max(0.1, piece.end-piece.start))
	}
	raw, err := exec.CommandContext(ctx, "ffmpeg", append(append([]string{"-hide_banner", "-nostats", "-nostdin", "-threads", "1",
		"-ss", strconv.FormatFloat(piece.start, 'f', 3, 64), "-t", strconv.FormatFloat(length, 'f', 3, 64)}, inputOf(piece.audio)...),
		"-map", "0:a:0", "-af", "ebur128=framelog=quiet", "-f", "null", "-")...).CombinedOutput()
	if err != nil {
		return 0, err
	}
	all := integrated.FindAllSubmatch(raw, -1)
	if len(all) == 0 {
		return 0, errors.New("ffmpeg says nothing")
	}
	level, err := strconv.ParseFloat(string(all[len(all)-1][1]), 64)
	if err != nil || math.IsNaN(level) || math.IsInf(level, 0) {
		return -70, nil // silence
	}
	return level, nil
}

func (s *server) loudnessOf(w http.ResponseWriter, r *http.Request) {
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	if !s.nav.allowed(credentials(r)) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 40, "message": "Wrong username or password"}})
		return
	}
	asked := strings.Split(r.Form.Get("ids"), ",")
	asked = asked[:min(len(asked), loudAtOnce)]
	now := url.Values{"id": slices.Clone(asked)}
	s.copies.known(now) // files renamed since
	_, songs := s.catalog.current()
	levels := map[string]float64{}
	for i, id := range now["id"] {
		at := slices.IndexFunc(songs, func(song rawSong) bool { return song.ID == id })
		if at < 0 || r.Context().Err() != nil {
			continue
		}
		piece, ok := s.tracks.find(id)
		if !ok {
			piece = cut{audio: songs[at].full()}
		}
		if level, ok := s.loudness.of(id, songs[at].Size, piece); ok {
			levels[asked[i]] = level
		}
	}
	reply(map[string]any{"status": "ok", "version": apiVersion, "qnapLoudness": map[string]any{"levels": levels}})
}
