package main

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func nothing(*http.Request) (int, string) { return 500, "" }

func TestAITellsCopies(t *testing.T) {
	make := func(id, title, artist, path string, seconds float64) rawSong {
		return rawSong{ID: id, Title: title, Artist: artist, Path: path, Suffix: "mp3", BitRate: 320, Duration: seconds, LibraryPath: "/m"}
	}
	songs := []rawSong{
		make("a", "后来", "刘若英", "a/后来.mp3", 341),
		make("b", "后来", "", "b/x9.mp3", 342),                  // no artist
		make("c", "后来 (电影主题曲)", "刘若英 & 某人", "c/后来.mp3", 340),  // more in the names
		make("d", "后来 (Live)", "刘若英", "d/后来 (Live).mp3", 341), // another version: never asked
		make("e", "后来", "刘若英", "e/后来.mp3", 360),               // too long: never asked
		make("f", "后来", "路人", "f/后来.mp3", 341),                // somebody else's
	}
	songs[1].BitRate, songs[2].BitRate = 128, 192
	_, a := setUp(t, nothing, songs)
	facts, _ := a.catalog.current()
	items := a.doubtful(facts, songs)
	keys := []string{}
	for _, one := range items {
		keys = append(keys, one.key)
	}
	if !slices.Equal(keys, []string{"a|b", "a|c"}) {
		t.Fatal(keys)
	}
	// The first answer forgets one; only that one is asked again.
	questions := model(t, a, `{"items":[{"n":1,"same":true}]}`, `{"items":[{"n":1,"same":false}]}`)
	if err := a.alike(context.Background(), items); err != nil {
		t.Fatal(err)
	}
	if len(*questions) != 2 || strings.Contains((*questions)[1], "x9.mp3") {
		t.Error(*questions)
	}
	a.catalog.again()
	found := a.catalog.found
	if one := found["b"]; !one.Double || one.Better != "a" || strings.Join(one.Artists, "") != "刘若英" {
		t.Errorf("%+v", one)
	}
	for _, id := range []string{"a", "c", "d", "e", "f"} {
		if found[id].Double {
			t.Error(id, "is no copy")
		}
	}
	if left := a.doubtful(found, songs); len(left) != 0 {
		t.Error("asked again", left)
	}
	a.order(context.Background(), "ai-forget", nil)
	if a.catalog.found["b"].Double {
		t.Error("cannot be undone")
	}
}

func TestAINamesTheRest(t *testing.T) {
	songs := untagged("理想", "怪歌", "没人知道")
	songs[0].Path, songs[0].Title = "x/理想.mp3", "理想"
	songs = append(songs, rawSong{ID: "own", Title: "成都", Artist: "赵雷", Path: "成都.mp3", Duration: 300}, rawSong{ID: "copy", Title: "理想", Artist: "赵雷", Path: "y/理想.mp3", Duration: 900})
	_, a := setUp(t, nothing, songs)
	model(t, a, `{"items":[{"n":1,"artist":"赵雷","title":"理想","style":"民谣"},{"n":2,"artist":"编出来的人","style":""},{"n":3,"artist":""}]}`,
		`{"items":[{"n":1,"style":"流行"},{"n":2,"style":""}]}`)
	var ask []aiItem
	for _, one := range a.waiting() {
		if one.what == askWhose {
			ask = append(ask, one)
		}
	}
	if len(ask) != 3 {
		t.Fatal(ask)
	}
	if err := a.whose(context.Background(), ask); err != nil {
		t.Fatal(err)
	}
	a.catalog.again()
	if one := a.catalog.found["理想"]; strings.Join(one.Artists, "") != "赵雷" || !one.Guess || one.Style == "" {
		t.Errorf("%+v", one)
	}
	if one := a.catalog.found["怪歌"]; len(one.Artists) != 0 {
		t.Error("an invented artist", one.Artists)
	}
	// Those without a style are asked once more, for the likeliest.
	var press []aiItem
	for _, one := range a.waiting() {
		if one.what == askPress {
			press = append(press, one)
		}
	}
	if len(press) != 2 {
		t.Fatal(press)
	}
	if err := a.settle(context.Background(), press); err != nil {
		t.Fatal(err)
	}
	a.catalog.again()
	if a.catalog.found[press[0].id].Style != "流行" {
		t.Errorf("%+v", a.catalog.found)
	}
	for _, one := range a.waiting() {
		if one.what == askPress || one.what == askWhose {
			t.Error("asked again", one)
		}
	}
}

func TestAIHelpsToFindLyrics(t *testing.T) {
	songs := []rawSong{{ID: "s", Title: "理相", Artist: "赵磊", Path: "理相.mp3", Duration: 300, LibraryPath: "/m"}}
	searched := []string{}
	o, a := setUp(t, func(r *http.Request) (int, string) {
		if r.URL.Host == "lrclib.net" {
			searched = append(searched, r.URL.Query().Encode())
			if strings.Contains(r.URL.RawQuery, url.QueryEscape("赵雷")) {
				return 200, `[{"trackName":"理想","artistName":"赵雷","duration":300,"syncedLyrics":"[00:01.00]一\n[00:02.00]二\n[00:03.00]三\n[00:04.00]四"}]`
			}
			return 200, `[]`
		}
		return 200, `{"code":200,"result":{},"results":[],"req":{"code":0,"data":{"body":{"song":{"list":[]}}}}}`
	}, songs)
	path := filepath.Join(o.dir, "lyrics", "s.lrc")
	if got := o.words(context.Background(), "s"); got != "" {
		t.Error(got)
	}
	if raw, err := os.ReadFile(path); err != nil || len(raw) != 0 {
		t.Error("should note that nobody has them", err)
	}
	questions := model(t, a, `{"names":[{"title":"理想","artist":"赵雷"}]}`)
	if got := o.words(context.Background(), "s"); !strings.Contains(got, "四") {
		t.Error(got, searched)
	}
	if o.words(context.Background(), "s"); len(*questions) != 1 {
		t.Error("asked again")
	}
	// Not even so: noted, and the model is not asked every time.
	os.WriteFile(path, nil, 0o644)
	questions = model(t, a, `{"names":[]}`)
	o.words(context.Background(), "s")
	if got := o.words(context.Background(), "s"); got != "" || len(*questions) != 1 {
		t.Error(got, len(*questions))
	}
}

func TestAIRetriesPoorLists(t *testing.T) {
	names, ids := []string{}, []string{}
	for i := range 30 {
		names = append(names, string(rune('甲'+i))+"歌")
	}
	songs := untagged(names...)
	for i := range songs {
		ids = append(ids, songs[i].ID)
		songs[i].Artist = []string{"赵雷", "周杰伦", "许巍"}[i/12]
	}
	_, a := setUp(t, nothing, songs)
	poor, good := `{"lists":[{"name":"一","pick":[1,2,3,4,5,6,7,8]}]}`, `{"lists":[{"name":"二","pick":[1,16,2,17,3,18,4,19]}]}`
	questions := model(t, a, poor, good)
	lists, err := a.choose(context.Background(), "next", "", "", ids, 0, 12, nil)
	if err != nil || lists[0].Name != "二" || len(*questions) != 2 || !strings.Contains((*questions)[1], "同一位歌手") {
		t.Error(err, lists, *questions)
	}
	// Switched off, the first answer is taken.
	if err := a.order(context.Background(), "ai-limit", url.Values{"limit": {"600000"}, "retry": {"0"}}); err != nil || a.summary()["limit"] != 600000 {
		t.Fatal(err)
	}
	questions = model2(t, a, poor)
	if lists, err = a.choose(context.Background(), "next", "", "", ids, 0, 12, nil); err != nil || lists[0].Name != "一" || len(*questions) != 1 {
		t.Error(err, lists, len(*questions))
	}
	// Playlists of one's own songs share none.
	model2(t, a, `{"lists":[{"name":"一","pick":[1,2,3,4]},{"name":"二","pick":[4,3,5,6,7]},{"name":"三","pick":[1]}]}`)
	lists, err = a.choose(context.Background(), "mix", "", "", ids, 0, 0, nil)
	if err != nil || len(lists) != 2 || !slices.Equal(lists[1].IDs, []string{ids[4], ids[5], ids[6]}) {
		t.Error(err, lists)
	}
}

// model2 keeps the limit as it is.
func model2(t *testing.T, a *ai, answers ...string) *[]string {
	limit := a.state.Limit
	questions := model(t, a, answers...)
	a.state.Limit = limit
	return questions
}
