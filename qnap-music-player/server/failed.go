package main

// Songs that would not play. Players report what they had to skip, and once a
// week, while nobody listens, the NAS looks for files that are suspicious
// without reading the whole library. Each one is decoded to its end to learn
// what is wrong. Files are never changed: a song that is broken is played from
// another copy, where there is one, and is looked at again when its file changes.

import (
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	listedTypes = " .mp3 .flac .m4a .m4b .mp4 .ape .wav .wv .tta .aiff .aif .dsf .dff .ogg .oga .opus .wma .aac .mpc .mka "
	// Downloads that only the shop's own program can open, and formats without an open decoder.
	lockedTypes = " .ncm .qmc0 .qmc2 .qmc3 .qmcflac .qmcogg .bkcmp3 .bkcflac .mflac .mflac0 .mgg .mgg1 .tkm .kgm .kgma .vpr .kwm "
	noDecoder   = " .ofr .ofs "
	mostFailed  = 500
)

type failure struct {
	Path     string `json:"path"`
	ID       string `json:"id,omitempty"` // empty for a file that is not in the library
	Title    string `json:"title,omitempty"`
	Artist   string `json:"artist,omitempty"`
	At       int64  `json:"at"`               // last reported or found
	Times    int    `json:"times,omitempty"`  // reported by players
	Device   string `json:"device,omitempty"` // which one, and what it said
	Said     string `json:"said,omitempty"`
	Verdict  string `json:"verdict,omitempty"` // "" until looked at, see look
	Cause    string `json:"cause,omitempty"`   // of "unreadable", see cause
	Stamp    string `json:"stamp,omitempty"`   // of the file then
	By       string `json:"by,omitempty"`      // the version that looked
	Instead  string `json:"instead,omitempty"` // song that is played for it
	Seconds  int    `json:"seconds,omitempty"` // that can be played
	Duration int    `json:"duration,omitempty"`
}

type failures struct {
	file  string
	wake  chan struct{}
	order sync.Mutex // one look at a time

	mu     sync.Mutex
	loaded bool
	state  struct {
		List   []failure `json:"list"`
		Swept  int64     `json:"swept"`
		Locked int       `json:"locked"`
	}
}

// open needs the lock.
func (f *failures) open() {
	if f.loaded {
		return
	}
	f.loaded = true
	if raw, err := os.ReadFile(f.file); err == nil && json.Unmarshal(raw, &f.state) != nil {
		f.state.List = nil
	}
}

// save needs the lock.
func (f *failures) save() {
	if err := writeFile(f.file, f.state); err != nil {
		log.Print("放不出来的歌存不了：", err)
	}
}

// note changes the entry of a file, or makes one.
func (f *failures) note(path string, change func(*failure)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.open()
	at := slices.IndexFunc(f.state.List, func(one failure) bool { return one.Path == path })
	if at < 0 {
		if len(f.state.List) >= mostFailed {
			f.state.List = f.state.List[1:]
		}
		f.state.List = append(f.state.List, failure{Path: path, At: time.Now().Unix()})
		at = len(f.state.List) - 1
	}
	change(&f.state.List[at])
	f.save()
}

func (f *failures) drop(match func(failure) bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.open()
	before := len(f.state.List)
	f.state.List = slices.DeleteFunc(f.state.List, match)
	if len(f.state.List) != before {
		f.save()
	}
}

func (f *failures) all() []failure {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.open()
	return slices.Clone(f.state.List)
}

func (f *failures) instead(id string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.open()
	for _, one := range f.state.List {
		if one.ID == id && id != "" {
			return one.Instead
		}
	}
	return ""
}

func (f *failures) nudge() {
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// look decodes a file and says what is wrong with it: "missing", "empty",
// "locked", "undecodable", "unreadable", "cut" when the end is missing, or "fine".
func look(ctx context.Context, path string, duration float64) (string, int) {
	info, err := os.Stat(path)
	switch {
	case err != nil:
		return "missing", 0
	case info.Size() == 0:
		return "empty", 0
	case has(lockedTypes, path), reallyIs(path) == "ncm":
		return "locked", 0
	case has(noDecoder, path):
		return "undecodable", 0
	}
	if _, err := listen(ctx, path); err != nil {
		return "unreadable", 0
	}
	seconds, err := playFile(ctx, path)
	switch {
	case err != nil || seconds < 0.05:
		return "unreadable", 0
	case duration > 0 && seconds < duration*0.97-2 && !allMusic(path):
		return "cut", int(seconds)
	}
	return "fine", int(seconds)
}

// allMusic is true for an MP3 that is music from its beginning to its end. Many do
// not say how long they are; the length in the library is only a guess then, and
// can be several times too long.
func allMusic(path string) bool {
	info, err := os.Stat(path)
	if is := reallyIs(path); err != nil || !strings.EqualFold(filepath.Ext(path), ".mp3") || is != "" && is != "mp3" || info.Size() > 300<<20 {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	raw = raw[min(tagSize(path), int64(len(raw))):]
	for _, mark := range []string{"Xing", "Info", "VBRI"} { // it does say how long it is
		if strings.Contains(string(raw[:min(len(raw), 300)]), mark) {
			return false
		}
	}
	music, inside := 0, false
	for at := 0; at+4 <= len(raw); {
		size := mp3Frame(raw[at:])
		// The same letters can stand anywhere: one frame has to follow another.
		if size == 0 || !inside && (at+size+4 > len(raw) || mp3Frame(raw[at+size:]) == 0) {
			at, inside = at+1, false
			continue
		}
		size = min(size, len(raw)-at)
		at, music, inside = at+size, music+size, true
	}
	return music > 0 && music >= len(raw)/100*97
}

// mp3Frame is the size of the frame (layer 3) that begins here, or 0.
func mp3Frame(raw []byte) int {
	if len(raw) < 4 || raw[0] != 0xff || raw[1]&0xe6 != 0xe2 || raw[1]>>3&3 == 1 {
		return 0
	}
	rates := [16]int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}
	hertz, samples := [4]int{44100, 48000, 32000, 0}[raw[2]>>2&3], 144
	if kind := raw[1] >> 3 & 3; kind != 3 { // MPEG 2 and 2.5
		rates = [16]int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}
		hertz, samples = hertz/2, 72
		if kind == 0 {
			hertz /= 2
		}
	}
	rate := rates[raw[2]>>4]
	if hertz == 0 || rate == 0 {
		return 0
	}
	return samples*rate*1000/hertz + int(raw[2]>>1&1)
}

// tagSize is what stands before the music.
func tagSize(path string) int64 {
	file, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer file.Close()
	head := make([]byte, 10)
	if _, err := io.ReadFull(file, head); err != nil || string(head[:3]) != "ID3" || wrongTag(path) {
		return 0
	}
	return int64(head[6])<<21 | int64(head[7])<<14 | int64(head[8])<<7 | int64(head[9]) + 10
}

// cause says more about a file without sound, for its owner and for whoever
// improves this program: "zeros", "page", "tag", or how FFmpeg puts it.
func cause(ctx context.Context, path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return ""
	}
	zeros, piece := true, make([]byte, 64<<10)
	for part := range int64(5) { // five places are enough
		n, _ := file.ReadAt(piece, max(0, info.Size()-int64(len(piece)))*part/4)
		if part == 0 && strings.Contains(strings.ToLower(string(piece[:min(n, 1000)])), "<html") {
			return "page"
		}
		zeros = zeros && strings.Trim(string(piece[:n]), "\x00") == ""
	}
	if zeros {
		return "zeros"
	}
	if tag := tagSize(path); tag > 0 && info.Size()-tag < 4096 {
		return "tag"
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	raw, _ := exec.CommandContext(ctx, "ffmpeg", append(append([]string{"-hide_banner", "-v", "error", "-nostdin", "-t", "5"}, inputOf(path)...), "-map", "0:a:0", "-f", "null", "-")...).CombinedOutput()
	first, _, _ := strings.Cut(strings.TrimSpace(strings.ReplaceAll(string(raw), "file:"+path, "")), "\n")
	if _, rest, ok := strings.Cut(first, "] "); ok && first[0] == '[' {
		first = rest
	}
	return short(strings.TrimLeft(first, ": "), 100)
}

func broken(verdict string) bool {
	return verdict != "" && verdict != "fine" && verdict != "missing"
}

// check looks at one entry again, if there is a reason to.
func (s *server) check(ctx context.Context, one failure) {
	f := &s.failed
	f.order.Lock()
	defer f.order.Unlock()
	_, songs := s.catalog.current()
	if at := slices.IndexFunc(songs, func(song rawSong) bool { return song.ID == one.ID }); at >= 0 && one.ID != "" {
		song := songs[at]
		path := s.pathOf(song)
		if path != one.Path { // renamed since
			f.drop(func(other failure) bool { return other.Path == one.Path })
			one.Path, one.Stamp = path, ""
		}
		one.Title, one.Artist, one.Duration = song.Title, song.Artist, int(song.Duration)
		if piece, ok := s.tracks.find(song.ID); ok && piece.end > 0 {
			one.Duration = 0 // the file holds a whole album
		}
	}
	stamp := stampOf(one.Path)
	if stamp == "" {
		if folder := filepath.Dir(one.Path); stampOf(folder) != "" { // not just a disk that is away
			f.drop(func(other failure) bool { return other.Path == one.Path })
		}
		return
	}
	before := one.Verdict
	if one.Verdict == "" || one.Stamp != stamp || one.By != version {
		verdict, seconds := look(ctx, one.Path, float64(one.Duration))
		if ctx.Err() != nil {
			return
		}
		one.Verdict, one.Seconds, one.Stamp, one.By = verdict, seconds, stamp, version
		if one.Cause = ""; verdict == "unreadable" {
			one.Cause = cause(ctx, one.Path)
		}
	}
	one.Instead = ""
	if broken(one.Verdict) {
		one.Instead = s.twin(ctx, one, songs)
	}
	switch {
	case one.Verdict == "fine" && (one.Times == 0 || broken(before)):
		if broken(before) {
			log.Print("这首歌好了：", one.Path)
		}
		f.drop(func(other failure) bool { return other.Path == one.Path })
		return
	case one.Verdict != before:
		log.Printf("放不出来的歌：%s：%s", one.Path, one.Verdict)
	}
	f.note(one.Path, func(kept *failure) {
		one.Times, one.At, one.Device, one.Said = max(one.Times, kept.Times), max(one.At, kept.At), orElse(kept.Device, one.Device), orElse(kept.Said, one.Said)
		*kept = one
	})
}

func orElse(text, other string) string {
	if text != "" {
		return text
	}
	return other
}

// pathOf is the music itself, not what stands in for it.
func (s *server) pathOf(song rawSong) string {
	if piece, ok := s.tracks.find(song.ID); ok {
		return piece.audio
	}
	return song.full()
}

// twin finds the same recording in another file that does play.
func (s *server) twin(ctx context.Context, one failure, songs []rawSong) string {
	if one.ID == "" || keyOf(one.Title) == "" || keyOf(one.Artist) == "" {
		return ""
	}
	tried := 0
	for _, song := range songs {
		if song.ID == one.ID || song.off || song.Missing || song.Duration < 1 || keyOf(song.Title) != keyOf(one.Title) || keyOf(song.Artist) != keyOf(one.Artist) {
			continue
		}
		if one.Duration > 0 && (song.Duration < float64(one.Duration)-3 || song.Duration > float64(one.Duration)+3) {
			continue // a concert or another version
		}
		if piece, ok := s.tracks.find(song.ID); ok && piece.end > 0 {
			continue
		}
		if tried++; tried > 5 {
			break
		}
		if verdict, _ := look(ctx, s.pathOf(song), song.Duration); verdict == "fine" {
			return song.ID
		}
	}
	return ""
}

// sweep looks for files that are not what they seem, by their first bytes.
func (s *server) sweep(ctx context.Context, quiet func() bool) bool {
	_, songs := s.catalog.current()
	if len(songs) == 0 {
		return false
	}
	known := make(map[string]rawSong, len(songs))
	for _, song := range songs {
		known[song.full()] = song
	}
	seen := map[string]bool{}
	for _, one := range s.failed.all() {
		seen[one.Path] = true
	}
	locked := 0
	pause := time.NewTicker(20 * time.Millisecond) // the disks have other work
	defer pause.Stop()
	for _, root := range s.nav.folderList() {
		if root.Off {
			continue
		}
		err := filepath.WalkDir(root.Path, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			name := entry.Name()
			if entry.IsDir() {
				if path != root.Path && (strings.HasPrefix(name, ".") || strings.HasPrefix(name, "@") || name == binName) {
					return filepath.SkipDir
				}
				return nil
			}
			if strings.HasPrefix(name, ".") {
				return nil
			}
			if has(lockedTypes, name) {
				locked++
			} else if !has(listedTypes+noDecoder, name) {
				return nil
			}
			if seen[path] {
				return nil
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-pause.C:
			}
			song, listed := known[path]
			if listed && song.Duration >= 1 && reallyIs(path) != "" {
				return nil
			}
			for !quiet() {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(time.Minute):
				}
			}
			if info, err := entry.Info(); !listed && err == nil && time.Since(info.ModTime()) < time.Hour {
				return nil // still being copied, or not read yet
			}
			s.check(ctx, failure{Path: path, ID: song.ID, Title: song.Title, Artist: song.Artist, At: time.Now().Unix()})
			return nil
		})
		if err != nil {
			return false
		}
	}
	s.failed.mu.Lock()
	defer s.failed.mu.Unlock()
	s.failed.open()
	s.failed.state.Swept, s.failed.state.Locked = time.Now().Unix(), locked
	s.failed.save()
	return true
}

// followFailed checks what was reported soon, and everything else when it is quiet.
func (s *server) followFailed(ctx context.Context, quiet func() bool) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.failed.wake:
		case <-time.After(20 * time.Minute):
		}
		if _, songs := s.catalog.current(); len(songs) == 0 {
			continue
		}
		s.failed.drop(func(one failure) bool { // it was the network then
			return one.Verdict == "fine" && time.Since(time.Unix(one.At, 0)) > 14*24*time.Hour
		})
		still := quiet()
		for _, one := range s.failed.all() {
			if one.Verdict == "" || still {
				s.check(ctx, one)
			}
		}
		s.failed.mu.Lock()
		due := time.Since(time.Unix(s.failed.state.Swept, 0)) > 7*24*time.Hour
		s.failed.mu.Unlock()
		if due && still {
			s.sweep(ctx, quiet)
		}
	}
}

// reportFailed takes a player's word that it had to skip a song.
func (s *server) reportFailed(w http.ResponseWriter, r *http.Request) {
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	query := credentials(r)
	song, ok := s.fileOf(query, r.Form.Get("id"))
	if !ok {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 70, "message": "没有这首歌。"}})
		return
	}
	plain := func(name string, most int) string {
		return short(strings.Join(strings.Fields(r.Form.Get(name)), " "), most)
	}
	s.failed.note(s.pathOf(song), func(one *failure) {
		one.ID, one.Title, one.Artist, one.Duration = song.ID, song.Title, song.Artist, int(song.Duration)
		one.Times, one.At, one.Device, one.Said = one.Times+1, time.Now().Unix(), plain("device", 40), plain("said", 160)
	})
	log.Printf("放不出来，跳过了：《%s》%s（%s）", song.Title, plain("said", 160), plain("device", 40))
	s.failed.nudge()
	reply(map[string]any{"status": "ok", "version": apiVersion})
}

// instead plays the good copy of a broken song.
func (s *server) instead(r *http.Request) {
	query := r.URL.Query()
	if other := s.failed.instead(query.Get("id")); other != "" {
		query.Set("id", other)
		r.URL.RawQuery = query.Encode()
	}
}

func (s *server) failedOrder(order string, form url.Values) {
	switch order {
	case "failed-forget":
		s.failed.drop(func(one failure) bool { return one.Path == form.Get("path") })
	case "failed-check":
		s.failed.mu.Lock()
		s.failed.open()
		for i := range s.failed.state.List {
			s.failed.state.List[i].Verdict = ""
		}
		s.failed.state.Swept = 0
		s.failed.save()
		s.failed.mu.Unlock()
		s.failed.nudge()
	}
}

func (s *server) failedView() map[string]any {
	list := s.failed.all()
	slices.SortStableFunc(list, func(a, b failure) int { return int(b.At - a.At) })
	shown := []map[string]any{}
	for _, one := range list {
		path := one.Path
		for _, root := range s.nav.folderList() {
			if rest, ok := strings.CutPrefix(path, root.Path+"/"); ok {
				path = filepath.Join(root.Host, rest)
			}
		}
		shown = append(shown, map[string]any{"key": one.Path, "file": path, "title": repair(one.Title), "artist": repair(one.Artist), "cause": one.Cause, "at": time.Unix(one.At, 0).UTC().Format(time.RFC3339),
			"times": one.Times, "device": one.Device, "said": one.Said, "verdict": one.Verdict, "instead": one.Instead != "", "seconds": one.Seconds, "duration": one.Duration,
			"type": strings.ToLower(strings.TrimPrefix(filepath.Ext(one.Path), ".")), "is": reallyIs(one.Path)})
	}
	s.failed.mu.Lock()
	defer s.failed.mu.Unlock()
	swept := ""
	if s.failed.state.Swept > 0 {
		swept = time.Unix(s.failed.state.Swept, 0).UTC().Format(time.RFC3339)
	}
	return map[string]any{"list": shown, "swept": swept, "locked": strconv.Itoa(s.failed.state.Locked)}
}
