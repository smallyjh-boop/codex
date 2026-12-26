package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSongsThatDoNotPlay(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	root := t.TempDir()
	at := func(name string) string { return filepath.Join(root, name) }
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=440:d=20", "-ar", "96000", "-sample_fmt", "s32", at("good.flac")).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	good, _ := os.ReadFile(at("good.flac"))
	put := func(name string, raw []byte) {
		if err := os.WriteFile(at(name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-2 * time.Hour)
		os.Chtimes(at(name), old, old)
	}
	put("half.flac", good[:len(good)/2])
	put("lies.mp3", good)
	put("empty.mp3", nil)
	put("shop.ncm", []byte("CTENFDAM and more than that"))
	put("junk.flac", make([]byte, 5000))
	put("page.mp3", []byte("<!DOCTYPE html><html>not found"+strings.Repeat(" ", 5000)))
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "aevalsrc='if(lt(t,3),0,0.4*(random(0)-0.5))':d=20", "-q:a", "2", "-write_xing", "0", "-id3v2_version", "0", at("guess.mp3")).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	music, _ := os.ReadFile(at("guess.mp3"))
	tag := []byte{'I', 'D', '3', 3, 0, 0, 0x5f, 0, 0, 0} // 199 MB, it says
	put("tag.mp3", append(append(tag, make([]byte, 200)...), music...))
	if out, err := exec.Command("ffmpeg", "-v", "error", "-i", at("good.flac"), at("whole.mp3")).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	whole, _ := os.ReadFile(at("whole.mp3"))
	put("torn.mp3", whole[:len(whole)/2])
	put("words.mp3", append([]byte{'I', 'D', '3', 3, 0, 0, 0, 0, 39, 8}, bytes.Repeat([]byte("words"), 1000)...))
	os.Remove(at("whole.mp3"))
	hole := bytes.Clone(music)
	clear(hole[len(hole)/4:])
	put("hole.mp3", hole)

	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.URL.Query().Get("id")
		status := "ok"
		if r.URL.Query().Get("p") != "right" || id == "hidden" {
			status = "failed"
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": map[string]any{"status": status, "song": map[string]any{"id": id}}})
	}))
	defer fake.Close()
	nav := &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}, fixed: []folder{{Name: "Music", Host: "/share/Music", Path: root, Fixed: true}}}
	songs := []rawSong{
		{ID: "half", Title: "歌", Artist: "人", Path: "half.flac", Duration: 20},
		{ID: "live", Title: "歌", Artist: "人", Path: "good.flac", Duration: 60},
		{ID: "good", Title: "歌", Artist: "人", Path: "good.flac", Duration: 20},
		{ID: "lies", Title: "谎", Artist: "人", Path: "lies.mp3"},
		{ID: "empty", Title: "空", Artist: "人", Path: "empty.mp3"},
		{ID: "guess", Title: "没写多长", Artist: "人", Path: "guess.mp3", Duration: 120},
		{ID: "hole", Title: "空了一段", Artist: "人", Path: "hole.mp3", Duration: 20},
		{ID: "torn", Title: "断了", Artist: "人", Path: "torn.mp3", Duration: 20},
		{ID: "words", Title: "只有字", Artist: "人", Path: "words.mp3"},
		{ID: "tag", Title: "ÓÐÃ»ÓÐ", Artist: "人", Path: "tag.mp3"},
		{ID: "hidden", Title: "别人的", Artist: "人", Path: "good.flac"},
	}
	for i := range songs {
		songs[i].LibraryPath = root
	}
	s := &server{nav: nav, tracks: &tracks{}, catalog: &catalog{raw: songs}, copies: &copies{}, updates: &updater{},
		failed: failures{file: at("failed.json"), wake: make(chan struct{}, 1)}}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		s.rest(w, httptest.NewRequest("GET", "/rest/"+path+"&u=me&f=json", nil))
		return w
	}
	get("qnapFailed?id=half&p=wrong")
	get("qnapFailed?id=hidden&p=right")
	if len(s.failed.all()) != 0 {
		t.Fatal("anybody can report anything")
	}
	get("qnapFailed?id=half&p=right&device=iPhone&said=4")
	get("qnapFailed?id=half&p=right&device=iPhone&said=4")
	get("qnapFailed?id=good&p=right")
	for _, id := range []string{"guess", "hole", "tag", "torn", "words"} {
		get("qnapFailed?id=" + id + "&p=right")
	}
	ctx := context.Background()
	for _, one := range s.failed.all() {
		s.check(ctx, one)
	}
	if !s.sweep(ctx, func() bool { return true }) {
		t.Fatal("sweep")
	}
	entries := func() map[string]failure {
		got := map[string]failure{}
		for _, one := range s.failed.all() {
			got[filepath.Base(one.Path)] = one
		}
		return got
	}
	got := entries()
	for name, want := range map[string]string{"half.flac": "cut", "good.flac": "fine", "empty.mp3": "empty", "shop.ncm": "locked", "junk.flac": "unreadable", "page.mp3": "unreadable", "guess.mp3": "fine", "tag.mp3": "fine", "hole.mp3": "cut", "torn.mp3": "cut", "words.mp3": "unreadable"} {
		if got[name].Verdict != want {
			t.Errorf("%s: %q, not %q", name, got[name].Verdict, want)
		}
	}
	if one := got["half.flac"]; len(got) != 11 || one.Times != 2 || one.Instead != "good" || one.Device != "iPhone" {
		t.Errorf("%+v", got)
	}

	if got["junk.flac"].Cause != "zeros" || got["page.mp3"].Cause != "page" || got["words.mp3"].Cause != "tag" {
		t.Errorf("%+v", got)
	}
	if raw, _ := json.Marshal(s.failedView()); !strings.Contains(string(raw), "有没有") {
		t.Error(string(raw))
	}
	for _, format := range []string{"mp3", "lossless"} { // a wrong tag does not matter
		put("saved", get("stream?id=tag&format="+format+"&p=right").Body.Bytes())
		if seconds, _ := playFile(ctx, at("saved")); seconds < 19 {
			t.Error(format, seconds)
		}
	}

	// The broken one is played from the good file, in full depth and length.
	raw := get("stream?id=half&format=lossless&whole=1&p=right")
	put("out.flac", raw.Body.Bytes())
	sound, err := listen(ctx, at("out.flac"))
	seconds, _ := playFile(ctx, at("out.flac"))
	if err != nil || raw.Header().Get("Content-Type") != "audio/flac" || sound.rate != 96000 || sound.bits != 24 || seconds < 19.9 {
		t.Error(raw.Code, sound, seconds, err)
	}
	if w := get("stream?id=lies&format=mp3&p=right"); w.Header().Get("Content-Type") != "audio/mpeg" || w.Body.Len() < 1000 {
		t.Error("a FLAC that is called mp3 is not converted")
	}
	if w := get("stream?id=hidden&format=lossless&p=right"); w.Code != http.StatusNotFound {
		t.Error("songs of others can be heard:", w.Code)
	}

	// Surround sound as two channels: asked for as it is, but with the switch on.
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=440:d=5", "-ac", "6", at("six.flac")).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	t.Setenv("TMPDIR", t.TempDir())
	s.catalog.raw = append(s.catalog.raw, rawSong{ID: "six", Title: "六", Path: "six.flac", LibraryPath: root, Channels: 6, Duration: 5})
	whole = get("stream?id=six&stereo=1&p=right").Body.Bytes()
	put("two.flac", whole)
	if sound, err := listen(ctx, at("two.flac")); err != nil || sound.channels != 2 {
		t.Error("still surround:", sound, err)
	}
	part := httptest.NewRequest("GET", "/rest/stream?id=six&stereo=1&p=right&u=me&f=json", nil)
	part.Header.Set("Range", "bytes=1000-1999")
	piece := httptest.NewRecorder()
	s.rest(piece, part)
	if piece.Code != http.StatusPartialContent || !bytes.Equal(piece.Body.Bytes(), whole[1000:2000]) || len(s.mixed.files) != 1 {
		t.Error("cannot be read in pieces:", piece.Code, piece.Body.Len())
	}

	// A new file takes it off the list.
	put("half.flac", good)
	os.Chtimes(at("half.flac"), time.Now(), time.Now())
	os.Remove(at("shop.ncm"))
	for _, one := range s.failed.all() {
		s.check(ctx, one)
	}
	got = entries()
	if _, still := got["half.flac"]; still || got["shop.ncm"].Path != "" || s.failed.instead("half") != "" {
		t.Errorf("%+v", got)
	}
}

func TestFlacKeepsWhatIsThere(t *testing.T) {
	for _, one := range []struct {
		from sound
		want string
	}{{sound{codec: "ape", rate: 44100, bits: 16}, "s16"}, {sound{codec: "alac", rate: 192000, bits: 24}, "s32"}, {sound{codec: "dsd_lsbf_planar", rate: 352800, bits: 8}, "88200"}, {sound{codec: "pcm_f32le", rate: 384000, bits: 32}, "192000"}} {
		found := false
		for _, arg := range flacFor(one.from) {
			found = found || arg == one.want || strings.HasPrefix(arg, "aresample="+one.want+":")
		}
		if !found {
			t.Error(one, flacFor(one.from))
		}
	}
}

// Every sample that comes out is the one that is in the file.
func TestLosslessIsLossless(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	run := func(args ...string) []byte {
		out, err := exec.Command("ffmpeg", append([]string{"-v", "error", "-nostdin", "-y"}, args...)...).Output()
		if err != nil {
			t.Fatal(args, err)
		}
		return out
	}
	for name, how := range map[string][]string{
		"a.wv": {"-c:a", "wavpack", "-sample_fmt", "s16p"}, "b.wv": {"-c:a", "wavpack", "-sample_fmt", "s32p", "-ar", "96000"},
		"a.tta": {"-c:a", "tta", "-sample_fmt", "s16"}, "a.m4a": {"-c:a", "alac", "-sample_fmt", "s32p", "-ar", "192000"},
		"a.aiff": {"-c:a", "pcm_s24be"}, "a.wav": {"-c:a", "pcm_s24le", "-ar", "48000"},
		"six.wv": {"-c:a", "wavpack", "-sample_fmt", "s32p"}, "side.dts": {"-c:a", "dca", "-strict", "-2", "-ar", "48000"}, "eight.wav": {"-c:a", "pcm_s16le"},
	} {
		file := filepath.Join(t.TempDir(), name)
		// Something else in every channel, so that none can be mixed or swapped.
		channels, layout := 2, "stereo"
		switch strings.Split(name, ".")[0] {
		case "six":
			channels, layout = 6, "5.1"
		case "side":
			channels, layout = 6, "5.1(side)"
		case "eight":
			channels, layout = 8, "7.1"
		}
		tones := []string{}
		for i := range channels {
			tones = append(tones, fmt.Sprintf("(random(%d)-0.5)*%g", i, 1-float64(i)/10))
		}
		run(append([]string{"-f", "lavfi", "-i", "aevalsrc=exprs=" + strings.Join(tones, "|") + ":s=44100:d=2:c=" + layout}, append(how, file)...)...)
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/?format=lossless", nil)
		r.ParseForm()
		convert(w, r, cut{audio: file})
		if w.Body.Len() == 0 {
			t.Fatal(name, w.Code)
		}
		out := filepath.Join(t.TempDir(), "out.flac")
		os.WriteFile(out, w.Body.Bytes(), 0o600)
		before, after := run("-i", file, "-f", "s24le", "-"), run("-i", out, "-f", "s24le", "-")
		if len(before) < 400_000 || !bytes.Equal(before, after) {
			t.Error(name, "is not the same afterwards:", len(before), len(after))
		}
		if got, err := listen(context.Background(), out); err != nil || got.channels != channels || got.layout != layout {
			t.Error(name, got, err)
		}
	}
}
