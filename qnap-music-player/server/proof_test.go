package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestProof(t *testing.T) {
	sure := func(title string, artists ...string) found {
		return found{State: isSure, Fix: true, candidate: candidate{Title: title, Artists: artists}}
	}
	for i, c := range []struct {
		path, title, artist string // title "": none, Navidrome takes the file name
		web                 found
		judged              string // artist|title
		want                string // the new name, or "" with a reason
	}{
		{"03.晴天-周杰伦[320k].mp3", "", "", found{}, "", "周杰伦 - 晴天"},
		{"没听过-谁也不认识.mp3", "", "", found{}, "", ""},
		{"没听过-谁也不认识.mp3", "没听过", "谁也不认识", found{}, "", "谁也不认识 - 没听过"},
		{"没听过-谁也不认识.mp3", "", "", sure("没听过", "谁也不认识"), "", "谁也不认识 - 没听过"},
		{"x1.mp3", "忘情水", "刘德华", found{}, "", "刘德华 - 忘情水"},
		{"周杰伦 - 晴天.mp3", "忘情水", "刘德华", found{}, "", ""},             // which is right?
		{"周杰伦-晴天.mp3", "忘情水", "刘德华", found{}, "周杰伦|晴天", "周杰伦 - 晴天"}, // the model says it, and so does the file
		{"周杰伦-晴天.mp3", "忘情水", "刘德华", found{}, "王菲|红豆", ""},          // nobody else says that
		{"01.晴天.mp3", "晴天", "刘德华", sure("晴天", "周杰伦"), "", "周杰伦 - 晴天"},
		{"周杰伦/晴天.mp3", "", "周杰伦", found{}, "", "周杰伦 - 晴天"},
		{"晴天(Live)-周杰伦.mp3", "晴天", "周杰伦", found{}, "", ""}, // would hide that it is live
		{"晴天(Live)-周杰伦.mp3", "晴天(Live)", "周杰伦", found{}, "", "周杰伦 - 晴天(Live)"},
		{"01.mp3", "第三集", "单田芳", found{}, "", ""},
	} {
		s, _ := shelfOf(t, map[string]string{"x.mp3": "x"}, nil)
		song := rawSong{ID: "a", Title: first(c.title, stemOf(c.path)), Artist: first(c.artist, "[Unknown Artist]"), Path: c.path, LibraryPath: "/m", Duration: 200}
		s.catalog.more = func() learned { return learned{online: map[string]found{"a": c.web}} }
		facts, _ := tidyAll([]rawSong{song}, nil, s.catalog.more())
		s.judged = func() map[string]aiName {
			who, title, _ := strings.Cut(c.judged, "|")
			return map[string]aiName{"a": {Asked: gather(song, c.web).question(facts["a"].Title, facts["a"].Artists), Artist: who, Title: title}}
		}
		fact, why := s.prover([]rawSong{song})(song, facts["a"])
		name, other := nameFor(fact)
		if why = first(why, other); why != "" {
			name = ""
		}
		if name != c.want {
			t.Errorf("%d %s: %q (%s), want %q", i, c.path, name, why, c.want)
		}
	}
}

func manySongs(n int) map[string]string {
	files := map[string]string{}
	for i := range n {
		files[fmt.Sprintf("%03d.歌曲第%d首-周杰伦.mp3", i, i)] = fmt.Sprint("s", i)
	}
	return files
}

func TestRenameByItself(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	always := func() bool { return true }
	files := manySongs(70)
	files["没听过-谁也不认识.mp3"] = "rare"
	s, l := shelfOf(t, files, nil)
	last := l.at("069.歌曲第69首-周杰伦.mp3")
	l.stars[last], l.plays[last], l.list = true, 3, []string{last}
	start := l.files()
	if all, err := s.renameAll(ctx, ctx, always); !all || err != nil || !s.names.Proved || len(s.names.Rounds) != 2 || len(s.names.Rounds[0].List) != firstNames {
		t.Fatal(all, err, s.namesSaid, len(s.names.Rounds))
	}
	if s.names.Rounds[0].List[0].ID != last {
		t.Error("the trial has to begin with songs that have something to lose")
	}
	now := l.at("周杰伦 - 歌曲第69首.mp3")
	if strings.Contains(l.files(), "首-周杰伦") || !l.stars[now] || l.plays[now] != 3 || !slices.Equal(l.list, []string{now}) || !strings.Contains(s.namesSaid, "70 首") {
		t.Error(l.files(), l.list, s.namesSaid)
	}
	// How its neighbours were written still tells who sings the one that is left.
	if facts, _ := s.catalog.current(); !slices.Equal(facts[l.at("没听过-谁也不认识.mp3")].Artists, []string{"谁也不认识"}) {
		t.Error("its artist is forgotten", facts[l.at("没听过-谁也不认识.mp3")])
	}
	// One goes back, and stays so.
	wait := func(order string, form url.Values) {
		t.Helper()
		if err := s.nameOrder(ctx, order, form); err != nil {
			t.Fatal(order, err)
		}
		for range 600 {
			s.mu.Lock()
			job := s.job
			s.mu.Unlock()
			if job == "" {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	wait("names-back", url.Values{"id": {now}})
	s.renameAll(ctx, ctx, always)
	if l.at("069.歌曲第69首-周杰伦.mp3") != last || !l.stars[last] || strings.Count(l.files(), "周杰伦 - ") != 69 {
		t.Error("the one taken back did not stay", l.files())
	}
	wait("names-back-all", nil)
	if l.files() != start || s.namesWanted() {
		t.Error("not all are back", l.files(), s.said)
	}
	if all, _ := s.renameAll(ctx, ctx, always); all || l.files() != start {
		t.Error("goes on although it is switched off")
	}
}

func TestTrialStops(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, l := shelfOf(t, manySongs(60), nil)
	one := l.at("007.歌曲第7首-周杰伦.mp3")
	l.stars[one] = true
	start := l.files()
	l.forget = true // stars are said to be set, but are not
	if all, err := s.renameAll(ctx, ctx, func() bool { return true }); !all || err != nil || l.files() != start || !strings.Contains(s.names.Halted, "收藏") {
		t.Error(all, err, s.names.Halted, l.files())
	}
	s.renameAll(ctx, ctx, func() bool { return true })
	if l.files() != start {
		t.Error("went on")
	}
	if s.nameOrder(ctx, "names-auto-on", nil); s.names.Halted != "" {
		t.Error("cannot be tried again")
	}
}

func TestModelNames(t *testing.T) {
	asked := 0
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		text, _ := json.Marshal(`{"items":[{"n":1,"artist":"谁也不认识","title":"没听过"}]}`)
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%s}}],"usage":{"total_tokens":10}}`, text)
	}))
	defer model.Close()
	s, _ := shelfOf(t, map[string]string{"没听过-谁也不认识.mp3": "a", "也没听过-谁也不认识.mp3": "b", "还没听过-谁也不认识.mp3": "c", "都没听过-谁也不认识.mp3": "d", "全没听过-谁也不认识.mp3": "e"}, nil)
	data := t.TempDir()
	o := newOnline(filepath.Dir(s.binFile), s.nav, s.catalog)
	a := newAI(data, s.catalog, o)
	a.file = filepath.Join(data, "ai.json")
	a.state.URL, a.state.Model = model.URL, "m"
	s.judged, a.unclear = a.named, s.unclear
	ready, open, _, _ := s.propose()
	items := s.unclear()
	if len(ready) != 0 || len(open) != 5 || len(items) != 5 {
		t.Fatal(len(ready), len(open), len(items))
	}
	at := slices.IndexFunc(items, func(one aiItem) bool { return strings.HasPrefix(one.File, "没听过") })
	if err := a.settle(context.Background(), items[at:at+1]); err != nil {
		t.Fatal(err)
	}
	if ready, _, _, _ := s.propose(); len(ready) != 1 || filepath.Base(ready[0].to) != "谁也不认识 - 没听过.mp3" || len(s.unclear()) != 4 {
		t.Error(len(ready), len(s.unclear()), asked)
	}
}

func TestProposeSpeed(t *testing.T) {
	s, _ := shelfOf(t, map[string]string{"x.mp3": "x"}, nil)
	for i := range 32_000 {
		s.catalog.raw = append(s.catalog.raw, rawSong{ID: fmt.Sprint(i), Title: fmt.Sprintf("%03d.歌%d-周杰伦", i%1000, i), Artist: "[Unknown Artist]", Path: fmt.Sprintf("d%d/%03d.歌%d-周杰伦.mp3", i%500, i%1000, i), LibraryPath: s.nav.fixed[0].Path, Duration: 200})
	}
	s.catalog.compute()
	begun := time.Now()
	ready, _, _, _ := s.propose()
	t.Logf("%d in %v", len(ready), time.Since(begun))
	if len(ready) < 31_000 {
		t.Error(len(ready))
	}
}
