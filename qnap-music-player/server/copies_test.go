package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type shelf struct {
	*copies
	root  string
	asked []string // what Navidrome was told
}

// copiesOf makes a library of files, with a Navidrome that knows what is liked.
func copiesOf(t *testing.T, songs []rawSong, contents map[string]string) *shelf {
	root, data := t.TempDir(), t.TempDir()
	os.Mkdir(filepath.Join(data, "qnap"), 0o755)
	for i := range songs {
		songs[i].LibraryPath = root
		path := songs[i].full()
		os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte(contents[songs[i].ID]), 0o644); err != nil {
			t.Fatal(err)
		}
		songs[i].Size = int64(len(contents[songs[i].ID]))
	}
	l := &shelf{root: root}
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		switch path := r.URL.Path; {
		case path == "/api/user":
			w.Write([]byte(`[{"userName":"boss","isAdmin":true},{"userName":"kid"}]`))
		case path == "/api/song" && r.Header.Get("X-Test") == "kid":
			w.Write([]byte(`[{"id":"mp3low","starred":true,"rating":4,"playCount":3,"playDate":"2026-01-02T03:04:05Z"},{"id":"mp3"},{"id":"twin2"}]`))
		case path == "/api/song":
			w.Write([]byte(`[]`))
		case path == "/api/playlist":
			w.Write([]byte(`[{"id":"p","ownerName":"kid","rules":null},{"id":"clever","ownerName":"kid","rules":{"all":[]}}]`))
		case path == "/api/playlist/p/tracks":
			w.Write([]byte(`[{"mediaFileId":"other"},{"mediaFileId":"mp3low"},{"mediaFileId":"flac"}]`))
		default:
			if path != "/rest/startScan" && path != "/rest/getScanStatus" {
				l.asked = append(l.asked, r.Header.Get("X-Test")+" "+path+" "+strings.Join(r.Form["id"], ",")+strings.Join(r.Form["songId"], ","))
			}
			w.Write([]byte(`{"subsonic-response":{"status":"ok"}}`))
		}
	}))
	t.Cleanup(fake.Close)
	nav := &navidrome{base: fake.URL, header: "X-Test", data: data, admin: "boss", client: fake.Client(),
		fixed: []folder{{Name: "Music", Host: "/share/Music", Path: root, Fixed: true}}}
	c := newCatalog(data, nav)
	l.copies = newCopies(data, nav, c, newTracks(data, nav))
	l.changed = func() {}
	c.raw = songs
	if err := c.again(); err != nil {
		t.Fatal(err)
	}
	return l
}

func song(id, path string, rate int) rawSong {
	return rawSong{ID: id, Path: path, Title: "海阔天空", Artist: "Beyond", Suffix: strings.TrimPrefix(filepath.Ext(path), "."), BitRate: rate, Duration: 320}
}

func (l *shelf) has(path string) bool { return exists(filepath.Join(l.root, path)) }

func TestClearCopies(t *testing.T) {
	ctx := context.Background()
	l := copiesOf(t, []rawSong{song("flac", "无损/a.flac", 900), song("mp3", "b.mp3", 320), song("mp3low", "旧/c.mp3", 128)},
		map[string]string{"flac": "lossless", "mp3": "good", "mp3low": "bad"})
	if g := l.groups(false); len(g) != 1 || len(g[0].songs) != 3 || len(g[0].drop) != 1 || !g[0].drop["mp3low"] {
		t.Fatalf("%+v", g)
	}
	if g := l.groups(true); len(g[0].drop) != 2 {
		t.Fatalf("%+v", g)
	}
	if _, err := l.plan([]string{"flac", "mp3", "mp3low"}); err == nil {
		t.Error("every copy could be cleared")
	}
	list, err := l.plan([]string{"mp3low"})
	if err != nil || len(list) != 1 || list[0].into != "mp3" {
		t.Fatal(list, err)
	}
	if err := l.clear(ctx, list, false); err != nil {
		t.Fatal(err)
	}
	if l.has("旧/c.mp3") || !l.has(binName+"/旧/c.mp3") || !l.has(binName+"/.ndignore") || !l.has("b.mp3") {
		t.Error("the file was not moved")
	}
	want := []string{"kid /rest/setRating mp3", "kid /rest/star mp3", "kid /rest/scrobble mp3,mp3,mp3", "kid /rest/createPlaylist other,mp3,flac"}
	if !slices.Equal(l.asked, want) {
		t.Errorf("%q", l.asked)
	}
	if found, _ := l.catalog.current(); !found["mp3low"].Off || len(l.groups(false)) != 0 {
		t.Error("still listed")
	}

	// Another program start knows about it, and it can go back, but not over a new file.
	again := newCopies(l.nav.data, l.nav, l.catalog, l.tracks)
	again.changed = func() {}
	os.WriteFile(filepath.Join(l.root, "旧/c.mp3"), []byte("new"), 0o644)
	if again.restore(ctx, nil); len(again.bin) != 1 || !strings.Contains(again.said, "同名") {
		t.Error(again.said)
	}
	os.Remove(filepath.Join(l.root, "旧/c.mp3"))
	if again.restore(ctx, []string{"mp3low"}); len(again.bin) != 0 || !l.has("旧/c.mp3") || l.has(binName+"/旧") {
		t.Error(again.said)
	}
}

func TestClearLeavesWhatIsNeeded(t *testing.T) {
	ctx := context.Background()
	l := copiesOf(t, []rawSong{song("a", "a.mp3", 320), song("b", "b.mp3", 128), song("c", "c.mp3", 64)}, map[string]string{"a": "1", "b": "22", "c": "333"})
	// The better file has gone in the meantime.
	os.Remove(filepath.Join(l.root, "a.mp3"))
	if err := l.clear(ctx, []move{{"b", "a"}}, false); err == nil || !l.has("b.mp3") {
		t.Error("moved the last one", err)
	}
	// Two names for one file.
	os.Symlink("b.mp3", filepath.Join(l.root, "a.mp3"))
	if err := l.clear(ctx, []move{{"b", "a"}}, false); err == nil || !l.has("b.mp3") {
		t.Error("moved the only file", err)
	}
	// "Not the same song" holds.
	if err := l.order(ctx, "copies-apart", url.Values{"id": {"c", "a", "b"}}); err != nil {
		t.Fatal(err)
	}
	if g := l.groups(false); len(g) != 1 || len(g[0].songs) != 2 || g[0].drop["c"] {
		t.Errorf("%+v", g)
	}
	// The sound of an album in one file.
	l.tracks.sources = map[string]source{"x.cue": {Audio: filepath.Join(l.root, "b.mp3")}}
	if g := l.groups(false); len(g) != 0 {
		t.Errorf("%+v", g)
	}
	if _, err := l.plan([]string{"b"}); err == nil {
		t.Error("an album's file could be cleared")
	}
}

func TestSameFiles(t *testing.T) {
	ctx := context.Background()
	x, y, z, w := song("x", "x.mp3", 128), song("y", "deep/er/x.mp3", 128), song("z", "z.mp3", 128), song("w", "w.mp3", 128)
	for _, one := range []*rawSong{&x, &y, &z, &w} {
		one.Artist, one.Title = "", one.ID // nothing says that they belong together
	}
	body := strings.Repeat("sound", 40_000)
	l := copiesOf(t, []rawSong{x, y, z, w}, map[string]string{"x": body, "y": body, "z": "X" + body[1:], "w": "short"})
	os.Link(filepath.Join(l.root, "x.mp3"), filepath.Join(l.root, "link.mp3"))
	link := x
	link.ID, link.Path = "link", "link.mp3"
	link.LibraryPath, link.Size = l.root, int64(len(body))
	l.catalog.raw = append(l.catalog.raw, link)
	if err := l.find(ctx); err != nil {
		t.Fatal(err)
	}
	if len(l.same) != 1 || !slices.Equal(l.same[0], []string{"x", "y"}) {
		t.Fatal(l.same)
	}
	// Changed after it was compared.
	path := filepath.Join(l.root, "deep/er/x.mp3")
	os.WriteFile(path, []byte("other"), 0o644)
	if err := l.clear(ctx, []move{{"y", "x"}}, true); err == nil || !exists(path) {
		t.Error("moved a file that is not the same any more")
	}
	os.WriteFile(path, []byte(body), 0o644)
	if err := l.find(ctx); err != nil {
		t.Fatal(err)
	}
	if err := l.clear(ctx, []move{{"y", "x"}}, true); err != nil || exists(path) || len(l.same) != 0 {
		t.Error(err, l.same)
	}
	// Emptying deletes what was put there and nothing else.
	mine := filepath.Join(l.root, binName, "mine.txt")
	os.WriteFile(mine, nil, 0o644)
	if err := l.empty(ctx, false); err != nil || l.has(binName+"/deep") || !exists(mine) || !l.has("x.mp3") || len(l.bin) != 0 {
		t.Error(err, l.said)
	}
}

func TestBinAfterACrash(t *testing.T) {
	l := copiesOf(t, []rawSong{song("a", "a.mp3", 320)}, map[string]string{"a": "1"})
	from := filepath.Join(l.root, "a.mp3")
	raw, _ := json.Marshal([]binned{{ID: "a", From: from, To: filepath.Join(l.root, binName, "a.mp3")}})
	os.WriteFile(l.binFile, raw, 0o644)
	if again := newCopies(l.nav.data, l.nav, l.catalog, l.tracks); len(again.bin) != 0 {
		t.Error("a file that was never moved counts as moved")
	}
}

func TestMissingSongsHideNothing(t *testing.T) {
	l := copiesOf(t, []rawSong{song("a", "a.mp3", 320), song("b", "b.mp3", 128)}, map[string]string{"a": "1", "b": "2"})
	if err := l.nav.choose(func(c *choices) error { c.Off = []string{l.root}; return nil }); err != nil {
		t.Fatal(err)
	}
	l.catalog.again()
	if found, _ := l.catalog.current(); found["b"].Double || !found["b"].Off {
		t.Errorf("%+v", found["b"])
	}
}

func TestClearingByItself(t *testing.T) {
	ctx := context.Background()
	twice := func() *shelf {
		x, y := song("x", "x.mp3", 128), song("y", "deep/x.mp3", 128)
		x.Artist, y.Artist = "", "" // only their bytes say that they are the same
		return copiesOf(t, []rawSong{x, y}, map[string]string{"x": "sound", "y": "sound"})
	}
	l := twice()
	if !l.wanted() || l.view(url.Values{})["auto"] != true {
		t.Error("not on by itself")
	}
	l.order(ctx, "copies-auto-off", nil)
	if err := l.automatic(ctx); err == nil || !l.has("deep/x.mp3") {
		t.Error("cleared while switched off", err)
	}
	if err := l.order(ctx, "copies-auto-on", nil); err != nil {
		t.Fatal(err)
	}
	if err := l.automatic(ctx); err != nil || l.has("deep/x.mp3") || !l.has("x.mp3") || !l.has(binName+"/deep/x.mp3") || !strings.Contains(l.auto, "移走了 1 首") {
		t.Error(err, l.auto)
	}
	// Put back, it stays, also after a new start; by hand it can still go.
	if err := l.restore(ctx, nil); err != nil {
		t.Fatal(err)
	}
	l.catalog.again()
	if err := l.automatic(ctx); err != nil || !l.has("deep/x.mp3") {
		t.Error("cleared again what was put back", err)
	}
	if raw, _ := os.ReadFile(l.nav.settingsFile()); !strings.Contains(string(raw), "deep/x.mp3") {
		t.Error("not remembered")
	}
	if len(l.alike(false)) != 1 {
		t.Error("cannot be cleared by hand any more")
	}

	l = twice()
	l.order(ctx, "copies-auto-on", nil)
	l.nav.choose(func(c *choices) error { c.Apart = []string{pairOf("x", "y")}; return nil })
	if err := l.automatic(ctx); err != nil || !l.has("deep/x.mp3") {
		t.Error("cleared songs said to be different", err)
	}

	// An account that may not hear every folder would lose the song.
	l = twice()
	l.order(ctx, "copies-auto-on", nil)
	if err := l.find(ctx); err != nil {
		t.Fatal(err)
	}
	l.nav.choose(func(c *choices) error { c.Limits["kid"] = []int{2}; return nil })
	if len(l.alike(true)) != 1 {
		t.Error("the same folder is fine")
	}
	l.catalog.raw[1].LibraryPath = "/elsewhere"
	if len(l.alike(true)) != 0 {
		t.Error("cleared from a folder somebody else needs")
	}
}

func TestSpareCopiesGoByThemselves(t *testing.T) {
	ctx := context.Background()
	songs := []rawSong{song("flac", "a.flac", 900), song("ape", "b.ape", 700), song("mp3", "c.mp3", 320), song("mp3low", "d.mp3", 128),
		song("live", "e.mp3", 128), song("nobody", "f.mp3", 64)}
	songs[4].Duration = 400
	songs[5].Artist, songs[5].Title = "", "无名"
	contents := map[string]string{"flac": "1", "ape": "22", "mp3": "333", "mp3low": "4444", "live": "55555", "nobody": "666666"}
	l := copiesOf(t, songs, contents)
	l.order(ctx, "copies-auto-on", nil)
	if err := l.automatic(ctx); err != nil {
		t.Fatal(err)
	}
	for path, stays := range map[string]bool{"a.flac": true, "b.ape": false, "c.mp3": true, "d.mp3": false, "e.mp3": true, "f.mp3": true} {
		if l.has(path) != stays {
			t.Errorf("%s stays: %v", path, !stays)
		}
	}
	plays := func() (n int) {
		for _, one := range l.asked {
			if strings.HasPrefix(one, "kid /rest/scrobble") {
				n++
			}
		}
		return n
	}
	if plays() != 1 {
		t.Errorf("%q", l.asked)
	}
	// A second try does not count the plays again.
	if err := l.handOver(ctx, []move{{"mp3low", "mp3"}}, false); err != nil || plays() != 1 {
		t.Error(err, l.asked)
	}
	if err := l.restore(ctx, []string{"ape"}); err != nil {
		t.Fatal(err)
	}
	l.catalog.again()
	if err := l.automatic(ctx); err != nil || !l.has("b.ape") {
		t.Error("cleared again what was put back", err)
	}
	// Switching off stops the work.
	if l.order(ctx, "copies-auto-off", nil); l.automatic(ctx) == nil {
		t.Error("went on")
	}
}

// The video of a song is no spare copy of its sound, and never the better one.
func TestVideosStay(t *testing.T) {
	ctx := context.Background()
	l := copiesOf(t, []rawSong{song("mp4", "MV/a.mp4", 1200), song("mp3", "b.mp3", 192), song("low", "c.mp3", 128)}, map[string]string{"mp4": "1", "mp3": "22", "low": "333"})
	if err := l.automatic(ctx); err != nil || !l.has("MV/a.mp4") || !l.has("b.mp3") || l.has("c.mp3") {
		t.Error(err, l.auto)
	}
	if n := l.catalog.count(l.nav.folderList()[0]); n != 2 {
		t.Error("songs in the folder:", n)
	}
	if bin := l.binView(); len(bin) != 1 || bin[0]["count"] != 1 || bin[0]["host"] != "/share/Music/"+binName {
		t.Error(bin)
	}
}
