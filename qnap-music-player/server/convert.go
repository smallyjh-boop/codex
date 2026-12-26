package main

// Converts music that a device cannot decode itself. At home it goes out as
// FLAC, so nothing is lost: ffmpeg knows APE, DSD, WavPack, TTA, TAK, DTS and
// many others. MP3 is for the way through the internet; for most files that is
// Navidrome's own work, which also keeps what it converted.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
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

const twoChannels = "aformat=channel_layouts=stereo"

// surround is what FLAC can hold; devices with two loudspeakers mix it themselves.
func surround(from sound) string {
	if from.channels <= 2 {
		return twoChannels
	}
	layout := from.layout
	if !slices.Contains([]string{"3.0", "quad", "5.0", "5.0(side)", "5.1", "5.1(side)", "6.1", "7.1"}, layout) {
		layout = map[int]string{3: "3.0", 4: "quad", 5: "5.0", 6: "5.1", 7: "6.1"}[from.channels]
		if layout == "" {
			layout = "7.1"
		}
	}
	return "aformat=channel_layouts=" + layout
}

type sound struct {
	codec string
	rate  int
	bits  int

	channels int
	layout   string
}

func listen(ctx context.Context, path string) (sound, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "ffprobe", append([]string{"-v", "error", "-select_streams", "a:0",
		"-show_entries", "stream=codec_name,sample_rate,channels,channel_layout,bits_per_raw_sample,bits_per_sample,sample_fmt", "-of", "json"}, inputOf(path)...)...).Output()
	if err != nil {
		return sound{}, err
	}
	var answer struct {
		Streams []struct {
			Codec    string `json:"codec_name"`
			Rate     string `json:"sample_rate"`
			Raw      string `json:"bits_per_raw_sample"`
			Bits     int    `json:"bits_per_sample"`
			Format   string `json:"sample_fmt"`
			Channels int    `json:"channels"`
			Layout   string `json:"channel_layout"`
		}
	}
	if err := json.Unmarshal(raw, &answer); err != nil || len(answer.Streams) == 0 {
		return sound{}, errors.New("no sound in it")
	}
	one := answer.Streams[0]
	got := sound{codec: one.Codec, bits: one.Bits, channels: one.Channels, layout: one.Layout}
	got.rate, _ = strconv.Atoi(one.Rate)
	if bits, _ := strconv.Atoi(one.Raw); bits > 0 {
		got.bits = bits
	}
	if got.bits == 0 && !strings.HasPrefix(one.Format, "s16") && !strings.HasPrefix(one.Format, "u8") {
		got.bits = 24
	}
	return got, nil
}

// flacFor keeps rate and depth, as far as players can take them.
func flacFor(from sound) []string {
	rate, dsd := from.rate, strings.HasPrefix(from.codec, "dsd_") || from.rate > 400_000
	switch {
	case dsd:
		rate = 88_200 // above that DSD is mostly noise, which amplifiers do not like
	case rate > 192_000 && rate%44_100 == 0:
		rate = 176_400
	case rate > 192_000:
		rate = 192_000
	}
	args := []string{"-c:a", "flac", "-compression_level", "2"}
	filter := "aresample," // a later -af takes the place of an earlier one
	if rate > 0 && rate != from.rate {
		// The usual filter lets some of the noise above hearing through, of which DSD has a lot.
		filter = "aresample=" + strconv.Itoa(rate) + ":filter_size=128:cutoff=0.95,"
	}
	args = append(args, "-af", filter+surround(from))
	if dsd || from.bits > 16 {
		return append(args, "-sample_fmt", "s32", "-bits_per_raw_sample", "24", "-f", "flac")
	}
	return append(args, "-sample_fmt", "s16", "-f", "flac")
}

// convert sends a piece of a file, as FLAC when the player asks for "lossless".
func convert(w http.ResponseWriter, r *http.Request, piece cut) {
	offset, _ := strconv.ParseFloat(r.Form.Get("timeOffset"), 64)
	start := piece.start + math.Max(0, offset)
	args := []string{"-v", "error", "-nostdin"}
	if start > 0 { // some decoders lose the beginning when asked for second 0
		args = append(args, "-ss", strconv.FormatFloat(start, 'f', 3, 64))
	}
	if piece.end > 0 {
		args = append(args, "-t", strconv.FormatFloat(math.Max(0.1, piece.end-start), 'f', 3, 64))
	}
	args = append(append(args, inputOf(piece.audio)...), "-map", "0:a:0", "-map_metadata", "-1", "-af", "aresample,"+twoChannels)
	kind := "audio/mpeg"
	if r.Form.Get("format") == "lossless" {
		from, err := listen(r.Context(), piece.audio)
		if err != nil {
			log.Print("放不了：", piece.audio, "：", err)
			w.WriteHeader(http.StatusUnsupportedMediaType)
			return
		}
		kind = "audio/flac"
		if r.Form.Get("stereo") == "1" {
			from.channels = 2
		}
		args = append(args, flacFor(from)...)
	} else {
		rate, _ := strconv.Atoi(r.Form.Get("maxBitRate"))
		if rate < 32 || rate > 320 {
			rate = 320
		}
		args = append(args, "-c:a", "libmp3lame", "-b:a", strconv.Itoa(rate)+"k", "-f", "mp3")
	}
	if r.Form.Get("whole") == "1" && kind == "audio/flac" {
		wholeFile(w, r, piece.audio, args)
		return
	}
	command := exec.CommandContext(r.Context(), "ffmpeg", append(args, "-")...)
	var said bytes.Buffer
	command.Stderr = &said
	output, err := command.StdoutPipe()
	if err == nil {
		err = command.Start()
	}
	if err != nil {
		log.Print(err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	defer command.Wait()
	buffer := make([]byte, 32<<10)
	begun := false
	for {
		n, err := output.Read(buffer)
		if n > 0 {
			if !begun {
				w.Header().Set("Content-Type", kind)
				w.Header().Set("Cache-Control", "no-store")
				begun = true
			}
			if _, failed := w.Write(buffer[:n]); failed != nil {
				command.Process.Kill()
				return
			}
			http.NewResponseController(w).Flush()
		}
		if err != nil {
			break
		}
	}
	if !begun && r.Context().Err() == nil {
		log.Print("放不了：", piece.audio, "：", lastLine(said.String()))
		w.WriteHeader(http.StatusUnsupportedMediaType)
	}
}

// wholeFile is for songs that are kept on a device: only a finished file says
// how long it is, without which nobody can seek in it.
func wholeFile(w http.ResponseWriter, r *http.Request, audio string, args []string) {
	file, err := os.CreateTemp("", "qnap-*.flac")
	if err != nil {
		log.Print(err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if said, err := exec.CommandContext(r.Context(), "ffmpeg", append(args, "-y", file.Name())...).CombinedOutput(); err != nil {
		if r.Context().Err() == nil {
			log.Print("放不了：", audio, "：", lastLine(string(said)))
		}
		w.WriteHeader(http.StatusUnsupportedMediaType)
		return
	}
	w.Header().Set("Content-Type", "audio/flac")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", time.Time{}, file)
}

func lastLine(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	return short(lines[len(lines)-1], 200)
}

// mixdown keeps the last surround songs that were made into two channels: a
// player asks for the same file again and again, piece by piece.
type mixdown struct {
	mu    sync.Mutex
	files []mixedFile
}

type mixedFile struct{ of, path string }

const (
	mixedKept = 3
	mixedWait = 15 * time.Second // players wait 20; a longer one is streamed instead
)

func (m *mixdown) get(ctx context.Context, audio string) (string, error) {
	return m.make(ctx, cut{audio: audio}, "flac", mixedWait)
}

// make gives a finished file in two channels, "flac" or "mp3".
func (m *mixdown) make(ctx context.Context, piece cut, kind string, wait time.Duration) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	of := fmt.Sprint(piece.audio, " ", stampOf(piece.audio), " ", piece.start, " ", piece.end, " ", kind)
	if at := slices.IndexFunc(m.files, func(one mixedFile) bool { return one.of == of }); at >= 0 {
		return m.files[at].path, nil
	}
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	from, err := listen(ctx, piece.audio)
	if err != nil {
		return "", err
	}
	from.channels = 2
	file, err := os.CreateTemp("", "qnap-two-*."+kind)
	if err != nil {
		return "", err
	}
	file.Close()
	args := []string{"-v", "error", "-nostdin"}
	if piece.start > 0 {
		args = append(args, "-ss", strconv.FormatFloat(piece.start, 'f', 3, 64))
	}
	if piece.end > 0 {
		args = append(args, "-t", strconv.FormatFloat(math.Max(0.1, piece.end-piece.start), 'f', 3, 64))
	}
	args = append(append(args, inputOf(piece.audio)...), "-map", "0:a:0", "-map_metadata", "-1")
	if kind == "mp3" {
		args = append(args, "-af", "aresample,"+twoChannels, "-c:a", "libmp3lame", "-b:a", "320k", "-f", "mp3")
	} else {
		args = append(args, flacFor(from)...)
	}
	if err := exec.CommandContext(ctx, "ffmpeg", append(args, "-y", file.Name())...).Run(); err != nil {
		os.Remove(file.Name())
		return "", err
	}
	m.files = append(m.files, mixedFile{of, file.Name()})
	if len(m.files) > mixedKept {
		os.Remove(m.files[0].path)
		m.files = m.files[1:]
	}
	return file.Name(), nil
}

// inStereo answers for a surround song that is asked for as it is.
func (s *server) inStereo(w http.ResponseWriter, r *http.Request, query url.Values, id string) bool {
	song, ok := s.fileOf(query, id)
	if !ok || song.Channels <= 2 {
		return false
	}
	path, err := s.mixed.get(r.Context(), song.full())
	var file *os.File
	if err == nil {
		file, err = os.Open(path)
	}
	if err != nil {
		w.WriteHeader(http.StatusUnsupportedMediaType) // the player asks for a stream then
		return true
	}
	defer file.Close()
	w.Header().Set("Content-Type", "audio/flac")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "", time.Time{}, file)
	return true
}

// reallyIs looks at the first bytes: downloads often carry the wrong ending.
func reallyIs(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	head := make([]byte, 16)
	if n, _ := io.ReadFull(file, head); n < len(head) {
		return ""
	}
	if string(head[:3]) == "ID3" {
		size := int64(head[6])<<21 | int64(head[7])<<14 | int64(head[8])<<7 | int64(head[9])
		if n, _ := file.ReadAt(head, size+10); n < len(head) {
			return "mp3"
		}
	}
	for _, one := range [][2]string{{"fLaC", "flac"}, {"MAC ", "ape"}, {"OggS", "ogg"}, {"RIFF", "wav"}, {"wvPK", "wv"}, {"DSD ", "dsf"}, {"FRM8", "dff"},
		{"\x30\x26\xb2\x75", "wma"}, {"TTA1", "tta"}, {"tBaK", "tak"}, {"FORM", "aiff"}, {"MPCK", "mpc"}, {"MP+", "mpc"}, {"CTENFDAM", "ncm"}} {
		if strings.HasPrefix(string(head), one[0]) {
			return one[1]
		}
	}
	if string(head[4:8]) == "ftyp" {
		return "m4a"
	}
	if head[0] == 0xff && head[1]&0xe0 == 0xe0 {
		return "mp3"
	}
	return ""
}

// wrongTag is true for an MP3 whose tag claims to be longer than the whole file.
// Programs skip all of it then and find no music.
func wrongTag(path string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	head := make([]byte, 10)
	info, err := file.Stat()
	if _, failed := io.ReadFull(file, head); failed != nil || err != nil || string(head[:3]) != "ID3" {
		return false
	}
	return int64(head[6])<<21|int64(head[7])<<14|int64(head[8])<<7|int64(head[9]) > info.Size()-10
}

// forced says how FFmpeg has to be told to open an MP3 that it does not know by
// itself; nil for nearly every file. Only a strange beginning costs a closer look.
func forced(path string) []string {
	if !strings.EqualFold(filepath.Ext(path), ".mp3") {
		return nil
	}
	if wrongTag(path) {
		return []string{"-f", "mp3", "-skip_initial_bytes", "10"}
	}
	if reallyIs(path) != "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", "file:"+path).Output()
	if rate, _ := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && rate > 0 {
		return nil
	}
	return []string{"-f", "mp3"}
}

// inputOf is how FFmpeg opens a file.
func inputOf(path string) []string { return append(forced(path), "-i", "file:"+path) }

// fileOf finds the file of a song that this account may hear.
func (s *server) fileOf(query url.Values, id string) (rawSong, bool) {
	_, songs := s.catalog.current()
	at := slices.IndexFunc(songs, func(song rawSong) bool { return song.ID == id })
	if at < 0 {
		return rawSong{}, false
	}
	ask := url.Values{"id": {id}}
	for key, value := range query {
		ask[key] = value
	}
	var got struct{ Song map[string]any }
	return songs[at], s.nav.ask("getSong", ask, &got) && got.Song != nil
}

// stream does what Navidrome does not: it says yes or no.
func (s *server) stream(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	format, id := r.Form.Get("format"), r.Form.Get("id")
	if piece, ok := s.tracks.find(id); ok {
		if !s.nav.allowed(query) { // Navidrome words the refusal
			return false
		}
		convert(w, r, piece)
		return true
	}
	if format != "lossless" && format != "mp3" {
		return r.Form.Get("stereo") == "1" && (format == "" || format == "raw") && s.inStereo(w, r, query, id)
	}
	song, ok := s.fileOf(query, id)
	if !ok {
		if format == "lossless" { // not in the list yet; the player takes MP3 then
			w.WriteHeader(http.StatusNotFound)
			return true
		}
		return false
	}
	// Navidrome sends a ".mp3" as it is, whatever is in it.
	if format == "mp3" {
		if is := reallyIs(song.full()); !strings.EqualFold(filepath.Ext(song.Path), ".mp3") || (is == "mp3" || is == "") && forced(song.full()) == nil {
			return false
		}
	}
	convert(w, r, cut{audio: song.full()})
	return true
}
