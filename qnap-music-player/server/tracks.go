package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Navidrome shows a whole-album file with a CUE sheet as one long song, and skips
// formats it cannot read. For each of their songs a tiny stand-in file (".qmt",
// a FLAC header with tags and length but no sound) goes into a library of its
// own, so favourites, playlists and play counts work as usual. When a stand-in
// is played, the sound comes from the real file, converted on the way.

const (
	standIn   = ".qmt"
	rareTypes = " .tak .dts .ac3 .eac3 .ra .rm .au .snd .caf .amr .awb .3gp .oma .aa3 .at3 .mlp .thd .voc .w64 "
	wholeType = " .ape .flac .wav .wv .tta .tak .m4a .alac .aiff .aif .dsf .dff .mp3 .shn "
)

type part struct {
	File  string  `json:"file"` // stand-in, below the tracks folder
	Start float64 `json:"start"`
	End   float64 `json:"end"` // 0: to the end of the file
}

type source struct {
	Audio string `json:"audio"`
	Stamp string `json:"stamp"`
	Whole bool   `json:"whole"` // the audio file itself is listed too, as one long song
	Parts []part `json:"parts"`
}

type cut struct {
	audio      string
	start, end float64
}

type tracks struct {
	dir, file string
	folders   []folder
	nav       *navidrome

	mu      sync.Mutex
	sources map[string]source // by CUE sheet or rare file
	cuts    map[string]cut    // by stand-in
	hidden  []string          // songs that are whole albums
	songs   map[string]string // song id -> stand-in, or "" for any other song
}

func newTracks(data string, folders []folder, nav *navidrome) *tracks {
	t := &tracks{dir: filepath.Join(data, "tracks"), file: filepath.Join(data, "qnap", "tracks.json"),
		folders: folders, nav: nav, sources: map[string]source{}, songs: map[string]string{}, hidden: []string{}}
	if raw, err := os.ReadFile(t.file); err == nil {
		json.Unmarshal(raw, &t.sources)
	}
	if raw, err := os.ReadFile(t.file + ".hidden"); err == nil {
		json.Unmarshal(raw, &t.hidden)
	}
	t.index()
	return t
}

func (t *tracks) index() {
	t.cuts = map[string]cut{}
	for _, item := range t.sources {
		for _, p := range item.Parts {
			t.cuts[p.File] = cut{item.Audio, p.Start, p.End}
		}
	}
}

func (t *tracks) summary() (int, []string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.cuts), t.hidden
}

func has(list, name string) bool {
	return strings.Contains(list, " "+strings.ToLower(filepath.Ext(name))+" ")
}

func stampOf(paths ...string) string {
	text := ""
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil {
			text += fmt.Sprintf("%d:%d ", info.ModTime().Unix(), info.Size())
		}
	}
	return text
}

// update looks through the music folders and makes or removes stand-ins.
func (t *tracks) update(ctx context.Context) error {
	t.mu.Lock()
	old := t.sources
	t.mu.Unlock()
	now := map[string]source{}
	changed := false
	for _, root := range t.folders {
		names, err := os.ReadDir(root.Path)
		if err != nil || len(names) == 0 { // perhaps a disk that is not there: keep what is known
			for key, item := range old {
				if strings.HasPrefix(key, root.Path+"/") {
					now[key] = item
				}
			}
			continue
		}
		covered := map[string]bool{} // audio files that a CUE sheet divides
		var rare []string
		err = filepath.WalkDir(root.Path, func(path string, entry fs.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				return nil // unreadable folder
			}
			if entry.IsDir() && path != root.Path && (strings.HasPrefix(entry.Name(), ".") || strings.HasPrefix(entry.Name(), "@")) {
				return filepath.SkipDir // QTS thumbnails, recycle bins
			}
			if entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
				return nil
			}
			if has(rareTypes, path) {
				rare = append(rare, path)
			}
			if !has(" .cue ", path) {
				return nil
			}
			raw, err := os.ReadFile(path)
			if err != nil || len(raw) > 1<<20 {
				return nil
			}
			sheet := parseCue(raw)
			if !sheet.usable() {
				return nil
			}
			audio := findAudio(path, sheet.files[0])
			if audio == "" || covered[audio] {
				return nil
			}
			covered[audio] = true
			stamp := stampOf(path, audio)
			if item, ok := old[path]; ok && item.Stamp == stamp && item.Audio == audio {
				now[path] = item
				return nil
			}
			changed = true
			now[path] = t.divide(ctx, root, path, audio, stamp, sheet)
			return nil
		})
		if err != nil {
			return err
		}
		for _, path := range rare {
			if covered[path] {
				continue
			}
			stamp := stampOf(path)
			if item, ok := old[path]; ok && item.Stamp == stamp {
				now[path] = item
				continue
			}
			changed = true
			now[path] = t.single(ctx, root, path, stamp)
		}
	}
	keep := map[string]bool{}
	for _, item := range now {
		for _, p := range item.Parts {
			keep[p.File] = true
		}
	}
	for _, item := range old {
		for _, p := range item.Parts {
			if !keep[p.File] {
				changed = true
				os.Remove(filepath.Join(t.dir, p.File))
			}
		}
	}
	t.mu.Lock()
	t.sources = now
	t.index()
	t.mu.Unlock()
	if changed {
		raw, _ := json.Marshal(now)
		if err := os.WriteFile(t.file+".new", raw, 0o644); err != nil {
			return err
		}
		if err := os.Rename(t.file+".new", t.file); err != nil {
			return err
		}
		log.Printf("整轨与特殊格式：%d 首", len(keep))
		if err := t.nav.scan(); err != nil {
			return err
		}
	}
	if err := t.nav.scanned(ctx); err != nil {
		return err
	}
	return t.findWhole(now)
}

// findAudio: CUE sheets often name another type or an old file name.
func findAudio(cue, name string) string {
	dir := filepath.Dir(cue)
	entries, _ := os.ReadDir(dir)
	base := func(file string) string { return strings.ToLower(strings.TrimSuffix(file, filepath.Ext(file))) }
	name = filepath.Base(strings.ReplaceAll(name, `\`, "/"))
	var audio []string
	for _, entry := range entries {
		if strings.EqualFold(entry.Name(), name) && has(wholeType, name) {
			return filepath.Join(dir, entry.Name())
		}
		if !entry.IsDir() && has(wholeType, entry.Name()) {
			audio = append(audio, entry.Name())
		}
	}
	for _, wanted := range []string{base(name), base(filepath.Base(cue)), strings.ToLower(filepath.Base(cue[:len(cue)-4]))} {
		for _, file := range audio {
			if base(file) == wanted || strings.ToLower(file) == wanted {
				return filepath.Join(dir, file)
			}
		}
	}
	if len(audio) == 1 {
		return filepath.Join(dir, audio[0])
	}
	return ""
}

type probe struct {
	seconds float64
	rate    int
	tags    map[string]string
}

func examine(ctx context.Context, path string) (probe, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "a:0",
		"-show_entries", "stream=sample_rate,duration:stream_tags:format=duration:format_tags", "-of", "json", "file:"+path).Output()
	if err != nil {
		return probe{}, fmt.Errorf("%s: %w", path, err)
	}
	var found struct {
		Streams []struct {
			Rate     string            `json:"sample_rate"`
			Duration string            `json:"duration"`
			Tags     map[string]string `json:"tags"`
		}
		Format struct {
			Duration string            `json:"duration"`
			Tags     map[string]string `json:"tags"`
		}
	}
	if err := json.Unmarshal(raw, &found); err != nil || len(found.Streams) == 0 {
		return probe{}, fmt.Errorf("%s: 没有声音", path)
	}
	result := probe{tags: map[string]string{}}
	result.rate, _ = strconv.Atoi(found.Streams[0].Rate)
	for _, text := range []string{found.Streams[0].Duration, found.Format.Duration} {
		if value, err := strconv.ParseFloat(text, 64); err == nil && result.seconds == 0 {
			result.seconds = value
		}
	}
	for _, tags := range []map[string]string{found.Streams[0].Tags, found.Format.Tags} {
		for key, value := range tags {
			result.tags[strings.ToLower(key)] = value
		}
	}
	return result, nil
}

func first(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// place is the folder for the stand-ins of one source, like the real one.
func (t *tracks) place(root folder, path string) string {
	relative, _ := filepath.Rel(root.Path, path)
	return filepath.Join(filepath.Base(root.Path), relative)
}

func (t *tracks) divide(ctx context.Context, root folder, cue, audio, stamp string, sheet cueSheet) source {
	item := source{Audio: audio, Stamp: stamp, Whole: !has(rareTypes, audio)}
	info, err := examine(ctx, audio)
	if err != nil {
		log.Print("读不了：", err)
		return item
	}
	dir := t.place(root, cue)
	album := first(sheet.title, info.tags["album"], filepath.Base(filepath.Dir(cue)))
	for i, track := range sheet.tracks {
		end := 0.0
		length := info.seconds - track.start
		if i+1 < len(sheet.tracks) {
			end = sheet.tracks[i+1].start
			length = end - track.start
		}
		if length <= 0 {
			continue
		}
		title := first(track.title, fmt.Sprintf("%s %02d", album, track.number))
		p := part{File: filepath.Join(dir, fmt.Sprintf("%02d%s", track.number, standIn)), Start: track.start, End: end}
		if err := t.write(p.File, length, [][2]string{
			{"TITLE", title}, {"ARTIST", first(track.artist, sheet.artist, info.tags["artist"])},
			{"ALBUMARTIST", first(sheet.artist, info.tags["album_artist"], info.tags["artist"])}, {"ALBUM", album},
			{"TRACKNUMBER", strconv.Itoa(track.number)}, {"DATE", first(sheet.date, info.tags["date"], info.tags["year"])},
			{"GENRE", first(sheet.genre, info.tags["genre"])}, {"DISCNUMBER", first(sheet.disc, info.tags["disc"])},
		}); err != nil {
			log.Print(err)
			continue
		}
		item.Parts = append(item.Parts, p)
	}
	t.cover(ctx, audio, dir)
	return item
}

func (t *tracks) single(ctx context.Context, root folder, path, stamp string) source {
	item := source{Audio: path, Stamp: stamp}
	info, err := examine(ctx, path)
	if err != nil {
		log.Print("读不了：", err)
		return item
	}
	relative := t.place(root, path)
	p := part{File: relative + standIn}
	name := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if err := t.write(p.File, info.seconds, [][2]string{
		{"TITLE", first(info.tags["title"], name)}, {"ARTIST", first(info.tags["artist"], info.tags["author"])},
		{"ALBUMARTIST", info.tags["album_artist"]}, {"ALBUM", first(info.tags["album"], filepath.Base(filepath.Dir(path)))},
		{"TRACKNUMBER", info.tags["track"]}, {"DATE", first(info.tags["date"], info.tags["year"])}, {"GENRE", info.tags["genre"]},
	}); err != nil {
		log.Print(err)
		return item
	}
	item.Parts = []part{p}
	t.cover(ctx, path, filepath.Dir(relative))
	return item
}

// write makes a stand-in: a FLAC file with a length and tags but no sound.
func (t *tracks) write(name string, seconds float64, tags [][2]string) error {
	const rate = 44100
	samples := uint64(math.Max(1, seconds) * rate)
	info := make([]byte, 34)
	binary.BigEndian.PutUint16(info[0:], 4096)
	binary.BigEndian.PutUint16(info[2:], 4096)
	binary.BigEndian.PutUint64(info[10:], uint64(rate)<<44|uint64(1)<<41|uint64(15)<<36|samples&(1<<36-1))

	number := func(list []byte, n int) []byte { return binary.LittleEndian.AppendUint32(list, uint32(n)) }
	comment := append(number(nil, 4), "qnap"...)
	filled := 0
	var fields []byte
	for _, tag := range tags {
		if tag[1] == "" {
			continue
		}
		text := tag[0] + "=" + strings.ToValidUTF8(tag[1], "")
		fields = append(number(fields, len(text)), text...)
		filled++
	}
	comment = append(number(comment, filled), fields...)

	size := func(kind byte, n int) []byte { return []byte{kind, byte(n >> 16), byte(n >> 8), byte(n)} }
	body := append([]byte("fLaC"), size(0, len(info))...)
	body = append(body, info...)
	body = append(body, size(0x84, len(comment))...)
	body = append(body, comment...)
	path := filepath.Join(t.dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, body, 0o644)
}

// cover copies the picture next to the music, or the one inside the file.
func (t *tracks) cover(ctx context.Context, audio, dir string) {
	target := filepath.Join(t.dir, dir)
	entries, _ := os.ReadDir(filepath.Dir(audio))
	pick := ""
	for _, entry := range entries {
		if !has(" .jpg .jpeg .png .webp ", entry.Name()) {
			continue
		}
		name := strings.ToLower(entry.Name())
		if pick == "" || strings.HasPrefix(name, "cover") || strings.HasPrefix(name, "folder") || strings.HasPrefix(name, "front") {
			pick = entry.Name()
		}
	}
	if pick != "" {
		if raw, err := os.ReadFile(filepath.Join(filepath.Dir(audio), pick)); err == nil && len(raw) < 20<<20 {
			os.WriteFile(filepath.Join(target, "cover"+strings.ToLower(filepath.Ext(pick))), raw, 0o644)
		}
		return
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	exec.CommandContext(ctx, "ffmpeg", "-v", "quiet", "-y", "-i", "file:"+audio, "-an", "-frames:v", "1", filepath.Join(target, "cover.jpg")).Run()
}

type nativeSong struct {
	ID          string `json:"id"`
	Path        string `json:"path"`
	LibraryPath string `json:"libraryPath"`
}

func (s nativeSong) full() string {
	if strings.HasPrefix(s.Path, s.LibraryPath+"/") {
		return s.Path
	}
	return filepath.Join(s.LibraryPath, s.Path)
}

// findWhole looks up the songs that are whole albums, for the player to leave out.
func (t *tracks) findWhole(sources map[string]source) error {
	whole := map[string]bool{}
	for _, item := range sources {
		if item.Whole && len(item.Parts) > 0 {
			whole[item.Audio] = true
		}
	}
	hidden := []string{}
	const size = 2000
	for start := 0; len(whole) > 0; start += size {
		var songs []nativeSong
		if err := t.nav.call("GET", fmt.Sprintf("/api/song?_start=%d&_end=%d&_sort=id&_order=ASC", start, start+size), nil, &songs); err != nil {
			return err
		}
		for _, song := range songs {
			if whole[song.full()] {
				hidden = append(hidden, song.ID)
			}
		}
		if len(songs) < size {
			break
		}
	}
	raw, _ := json.Marshal(hidden)
	os.WriteFile(t.file+".hidden", raw, 0o644)
	t.mu.Lock()
	t.hidden = hidden
	t.mu.Unlock()
	return nil
}

func (t *tracks) find(id string) (cut, bool) {
	t.mu.Lock()
	file, known := t.songs[id]
	empty := len(t.cuts) == 0
	t.mu.Unlock()
	if empty {
		return cut{}, false
	}
	if !known {
		var song nativeSong
		if t.nav.call("GET", "/api/song/"+url.PathEscape(id), nil, &song) != nil {
			return cut{}, false
		}
		if strings.HasSuffix(song.Path, standIn) {
			file, _ = filepath.Rel(t.dir, song.full())
		}
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.songs) > 100_000 {
		clear(t.songs)
	}
	t.songs[id] = file
	found, ok := t.cuts[file]
	return found, ok
}

// serve plays a stand-in; it returns false for every other song.
func (t *tracks) serve(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	piece, ok := t.find(r.Form.Get("id"))
	if !ok || !t.nav.allowed(query) { // Navidrome words the refusal
		return false
	}
	offset, _ := strconv.ParseFloat(r.Form.Get("timeOffset"), 64)
	rate, _ := strconv.Atoi(r.Form.Get("maxBitRate"))
	if rate < 32 || rate > 320 {
		rate = 320
	}
	start := piece.start + math.Max(0, offset)
	args := []string{"-v", "error", "-ss", strconv.FormatFloat(start, 'f', 3, 64)}
	if piece.end > 0 {
		args = append(args, "-t", strconv.FormatFloat(math.Max(0.1, piece.end-start), 'f', 3, 64))
	}
	args = append(args, "-i", "file:"+piece.audio, "-map", "0:a:0", "-map_metadata", "-1", "-ac", "2",
		"-c:a", "libmp3lame", "-b:a", strconv.Itoa(rate)+"k", "-f", "mp3", "-")
	command := exec.CommandContext(r.Context(), "ffmpeg", args...)
	output, err := command.StdoutPipe()
	if err == nil {
		err = command.Start()
	}
	if err != nil {
		log.Print(err)
		w.WriteHeader(http.StatusInternalServerError)
		return true
	}
	defer command.Wait()
	buffer := make([]byte, 32<<10)
	begun := false
	for {
		n, err := output.Read(buffer)
		if n > 0 {
			if !begun {
				w.Header().Set("Content-Type", "audio/mpeg")
				w.Header().Set("Cache-Control", "no-store")
				begun = true
			}
			if _, failed := w.Write(buffer[:n]); failed != nil {
				command.Process.Kill()
				return true
			}
			http.NewResponseController(w).Flush()
		}
		if err != nil {
			break
		}
	}
	if !begun {
		log.Print("放不了：", piece.audio)
		w.WriteHeader(http.StatusUnsupportedMediaType)
	}
	return true
}
