package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestNameFor(t *testing.T) {
	if got := tidyName("刘德华.flac"); got != "刘德华" {
		t.Error(got)
	}
	for _, c := range []struct {
		title string
		by    []string
		want  string
	}{
		{"晴天", []string{"周杰伦"}, "周杰伦 - 晴天"},
		{"千里之外", []string{"周杰伦", "费玉清"}, "周杰伦&费玉清 - 千里之外"},
		{"What? / Why: \"x\"", []string{"AC/DC"}, "AC／DC - What？ ／ Why： ＂x＂"},
		{"..晴天. ", []string{"周\u0000杰伦"}, "周杰伦 - 晴天"},
		{"晴天", nil, ""},
		{"", []string{"周杰伦"}, ""},
		{strings.Repeat("长", 80), []string{"周杰伦"}, ""},
	} {
		if got, why := nameFor(facts{Title: c.title, Artists: c.by}); got != c.want || (got == "") != (why != "") {
			t.Errorf("%q %q: %q %q", c.title, c.by, got, why)
		}
	}
}

// library is a Navidrome that treats files as version 0.65 does: a song with a
// title tag keeps its id wherever it is, any other is known by its name.
type library65 struct {
	root   string
	tags   map[string]string // content -> title tag
	seen   map[string]map[string]any
	stars  map[string]bool
	plays  map[string]int
	list   []string
	broken bool
	scans  int
	onScan func(n int)
}

func (l *library65) scan() {
	l.scans++
	if l.onScan != nil {
		l.onScan(l.scans)
	}
	for _, one := range l.seen {
		one["missing"] = true
	}
	filepath.WalkDir(l.root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.Contains(sounds, " "+filepath.Ext(path)+" ") {
			return nil
		}
		raw, _ := os.ReadFile(path)
		rel, _ := filepath.Rel(l.root, path)
		id, title := "f-"+fmt.Sprintf("%x", rel), stemOf(path)
		if tag := l.tags[string(raw)]; tag != "" {
			id, title = "t-"+string(raw), tag
		}
		l.seen[id] = map[string]any{"id": id, "title": title, "path": rel, "libraryPath": l.root, "suffix": "mp3", "bitRate": 320, "duration": 200, "size": len(raw), "missing": false}
		return nil
	})
}

func (l *library65) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.ParseForm()
	reply := func(value any) { json.NewEncoder(w).Encode(value) }
	fine := map[string]any{"subsonic-response": map[string]any{"status": "ok"}}
	switch path := r.URL.Path; path {
	case "/api/user":
		reply([]map[string]any{{"userName": "boss", "isAdmin": true}})
	case "/api/song":
		list := []map[string]any{}
		for id, one := range l.seen {
			if wanted := r.Form["id"]; len(wanted) == 0 || slices.Contains(wanted, id) {
				one["starred"], one["playCount"] = l.stars[id], l.plays[id]
				list = append(list, one)
			}
		}
		if r.Form.Get("_start") != "0" {
			list = nil
		}
		reply(list)
	case "/api/playlist":
		reply([]map[string]any{{"id": "p", "ownerName": "boss"}})
	case "/api/playlist/p/tracks":
		list := []map[string]any{}
		for _, id := range l.list {
			list = append(list, map[string]any{"mediaFileId": id})
		}
		reply(list)
	case "/rest/startScan":
		l.scan()
		reply(fine)
	case "/rest/star", "/rest/unstar":
		if l.broken {
			reply(map[string]any{"subsonic-response": map[string]any{"status": "failed"}})
			return
		}
		for _, id := range r.Form["id"] {
			l.stars[id] = path == "/rest/star"
		}
		reply(fine)
	case "/rest/scrobble":
		for _, id := range r.Form["id"] {
			l.plays[id]++
		}
		reply(fine)
	case "/rest/createPlaylist":
		l.list = slices.Clone(r.Form["songId"])
		reply(fine)
	default:
		reply(fine)
	}
}

func shelfOf(t *testing.T, files map[string]string, tags map[string]string) (*copies, *library65) {
	root, data := t.TempDir(), t.TempDir()
	os.Mkdir(filepath.Join(data, "qnap"), 0o755)
	for name, text := range files {
		os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0o755)
		os.WriteFile(filepath.Join(root, name), []byte(text), 0o644)
	}
	l := &library65{root: root, tags: tags, seen: map[string]map[string]any{}, stars: map[string]bool{}, plays: map[string]int{}}
	fake := httptest.NewServer(l)
	t.Cleanup(fake.Close)
	nav := &navidrome{base: fake.URL, header: "X-Test", data: data, admin: "boss", client: fake.Client(),
		fixed: []folder{{Name: "Music", Host: "/share/Music", Path: root, Fixed: true}}}
	s := newCopies(data, nav, newCatalog(data, nav), newTracks(data, nav))
	s.changed = func() {}
	l.scan()
	if err := s.catalog.update(context.Background()); err != nil {
		t.Fatal(err)
	}
	return s, l
}

func (l *library65) at(rel string) string {
	for id, one := range l.seen {
		if one["path"] == rel && one["missing"] == false {
			return id
		}
	}
	return ""
}

func (l *library65) files() string {
	var list []string
	filepath.WalkDir(l.root, func(path string, entry fs.DirEntry, err error) error {
		if !entry.IsDir() {
			rel, _ := filepath.Rel(l.root, path)
			list = append(list, rel)
		}
		return nil
	})
	return strings.Join(list, "|")
}

// round starts one and waits for its end.
func (s *copies) round(t *testing.T, ready []proposal) int64 {
	t.Helper()
	next := round{ID: int64(len(s.names.Rounds) + 1), Open: "on"}
	for _, one := range ready {
		next.List = append(next.List, renamed{ID: one.song.ID, From: one.song.full(), To: one.to, Title: one.fact.Title, Artists: one.fact.Artists})
	}
	s.names.Rounds = append(s.names.Rounds, next)
	if err := s.rename(context.Background(), next.ID)(context.Background()); err != nil {
		t.Error(err)
	}
	return next.ID
}

func TestRename(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, l := shelfOf(t, map[string]string{
		"老歌/03.晴天-周杰伦[320k].mp3": "one", "老歌/03.晴天-周杰伦[320k].lrc": "words", "老歌/02.七里香-周杰伦.mp3": "two",
		"x.mp3": "tagged", "什么都没有.mp3": "none", "周杰伦 - 稻香.mp3": "fine", "copy.mp3": "again", "整轨-刘德华.mp3": "cue", "整轨-刘德华.cue": "x",
	}, map[string]string{"tagged": "忘情水 - 刘德华", "again": "稻香 - 周杰伦"})
	one, tagged := l.at("老歌/03.晴天-周杰伦[320k].mp3"), l.at("x.mp3")
	l.stars[one], l.plays[one], l.stars[tagged] = true, 7, true
	l.list = []string{tagged, one, "other"}
	if err := s.catalog.change([]string{one}, edit{Style: "民谣"}, false, false, false); err != nil {
		t.Fatal(err)
	}
	s.nav.choices.Keep = []string{filepath.Join(l.root, "老歌/03.晴天-周杰伦[320k].mp3")}

	ready, open, fine, _ := s.propose()
	if len(ready) != 4 || len(open) != 2 || fine != 1 {
		t.Fatalf("%d %d %d %+v", len(ready), len(open), fine, open)
	}
	start := l.files()
	number := s.round(t, ready)
	want := "copy.mp3|什么都没有.mp3|刘德华 - 忘情水.mp3|周杰伦 - 稻香.mp3|整轨-刘德华.cue|整轨-刘德华.mp3|老歌/周杰伦 - 七里香.mp3|老歌/周杰伦 - 晴天.lrc|老歌/周杰伦 - 晴天.mp3"
	if got := l.files(); got != want {
		t.Errorf("%s\n%s", got, s.said)
	}
	now := l.at("老歌/周杰伦 - 晴天.mp3")
	if now == one || !l.stars[now] || l.plays[now] != 7 || !slices.Equal(l.list, []string{tagged, now, "other"}) || l.at("刘德华 - 忘情水.mp3") != tagged {
		t.Error("something was lost", l.stars, l.plays, l.list)
	}
	found, _ := s.catalog.current()
	if fact := found[now]; fact.Title != "晴天" || !slices.Equal(fact.Artists, []string{"周杰伦"}) || fact.Style != "民谣" {
		t.Errorf("%+v", fact)
	}
	if s.nav.choices.Keep[0] != filepath.Join(l.root, "老歌/周杰伦 - 晴天.mp3") {
		t.Error(s.nav.choices.Keep)
	}
	if ready, open, fine, _ := s.propose(); len(ready) != 0 || fine != 4 || len(open) != 3 {
		t.Error("offered again", len(ready), fine)
	}
	if !strings.Contains(s.said, "3 首") || !strings.Contains(s.said, "CUE") {
		t.Error(s.said)
	}

	old := url.Values{"id": {one, "x"}}
	if !s.known(old) || old["id"][0] != now || old["id"][1] != "x" {
		t.Error("a queue from before does not play", old)
	}

	// Meanwhile the star is taken away, and one more play comes. Then all goes back.
	l.stars[now] = false
	l.plays[now]++
	again := newCopies(s.nav.data, s.nav, s.catalog, s.tracks) // after a restart
	again.changed = func() {}
	again.names.Rounds[0].Open = "back"
	if err := again.rename(ctx, number)(ctx); err != nil {
		t.Fatal(err)
	}
	if got := l.files(); got != start {
		t.Error(got, again.said)
	}
	if l.at("老歌/03.晴天-周杰伦[320k].mp3") != one || l.stars[one] || l.plays[one] != 8 || !slices.Equal(l.list, []string{tagged, one, "other"}) || len(again.names.Pins) != 0 || again.names.Moved[now] != one || again.names.Moved[one] != "" {
		t.Error("not as before", l.stars, l.plays, l.list, again.names.Pins)
	}
}

func TestRenameIsSafe(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	files := map[string]string{"晴天-周杰伦.mp3": "one"}
	// The favourites cannot be handed over: the old name stays, the new one goes.
	s, l := shelfOf(t, files, nil)
	l.stars[l.at("晴天-周杰伦.mp3")], l.broken = true, true
	ready, _, _, _ := s.propose()
	s.names.Rounds = []round{{ID: 1, Open: "on", List: []renamed{{ID: ready[0].song.ID, From: ready[0].song.full(), To: ready[0].to}}}}
	if err := s.rename(ctx, 1)(ctx); err == nil || l.files() != "晴天-周杰伦.mp3" {
		t.Error(err, l.files())
	}
	// The program stops in the middle: both names are there. The next start goes on.
	s, l = shelfOf(t, files, nil)
	one := l.at("晴天-周杰伦.mp3")
	l.stars[one] = true
	ready, _, _, _ = s.propose()
	os.Link(ready[0].song.full(), ready[0].to)
	l.scan()
	s.catalog.update(ctx)
	s.names.Rounds = []round{{ID: 1, Open: "on", List: []renamed{{ID: one, From: ready[0].song.full(), To: ready[0].to, Title: "晴天", Artists: []string{"周杰伦"}, Blind: true}}}}
	if err := s.rename(ctx, 1)(ctx); err != nil || l.files() != "周杰伦 - 晴天.mp3" || !l.stars[l.at("周杰伦 - 晴天.mp3")] {
		t.Error(err, l.files(), l.stars)
	}
	// Another file has taken the name since the list was shown.
	s, l = shelfOf(t, files, nil)
	ready, _, _, _ = s.propose()
	os.WriteFile(ready[0].to, []byte("other"), 0o644)
	s.round(t, ready)
	if raw, _ := os.ReadFile(ready[0].to); string(raw) != "other" || l.files() != "周杰伦 - 晴天.mp3|晴天-周杰伦.mp3" {
		t.Error("written over", l.files())
	}
	// The list has to be the one that was shown; a song can be left out.
	s, _ = shelfOf(t, files, nil)
	if err := s.nameOrder(ctx, "names-all", url.Values{"version": {"old"}}); err == nil {
		t.Error("renamed something that was not shown")
	}
	ready, _, _, _ = s.propose()
	s.nameOrder(ctx, "names-keep", url.Values{"id": {ready[0].song.ID}})
	if ready, open, _, _ := s.propose(); len(ready) != 0 || len(open) != 1 || open[0].yes {
		t.Error("not left alone")
	}
}
