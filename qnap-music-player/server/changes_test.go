package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestOnlyChangedSongsAreSent(t *testing.T) {
	type song map[string]any
	var songs []song
	for i := range 4300 {
		songs = append(songs, song{"id": fmt.Sprintf("s%d", i), "title": fmt.Sprintf("歌 %d", i), "album": "专辑", "coverArt": "al-1"})
	}
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		body := map[string]any{"status": "ok"}
		if query.Get("p") != "right" {
			body["status"] = "failed"
		} else if strings.HasSuffix(r.URL.Path, "search3") {
			from, _ := strconv.Atoi(query.Get("songOffset"))
			count, _ := strconv.Atoi(query.Get("songCount"))
			body["searchResult3"] = map[string]any{"song": songs[min(from, len(songs)):min(from+count, len(songs))]}
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": body})
	}))
	defer fake.Close()
	s := &server{nav: &navidrome{base: fake.URL, client: fake.Client()}, tracks: &tracks{hidden: []string{"s1"}}, catalog: &catalog{found: map[string]facts{"s2": {Off: true}, "s3": {Title: "新歌名"}}}}
	s.nav.known = map[string]time.Time{}
	have := map[string]song{}
	marks := ""
	// read does what the page does and says how many songs were sent.
	read := func() int {
		sent, token := 0, ""
		for {
			form := url.Values{"u": {"me"}, "p": {"right"}, "marks": {marks}, "token": {token}}
			r := httptest.NewRequest("POST", "/rest/qnapSongs.view", strings.NewReader(form.Encode()))
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			w := httptest.NewRecorder()
			s.rest(w, r)
			var got struct {
				Response struct {
					Songs struct {
						Marks, Token string
						Groups       []int
						Songs        []song
						Left         int
					} `json:"qnapSongs"`
				} `json:"subsonic-response"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || len(got.Response.Songs.Marks) != groups*markSize {
				t.Fatal(err, w.Body.String()[:min(300, w.Body.Len())])
			}
			answer := got.Response.Songs
			gone := map[int]bool{}
			for _, group := range answer.Groups {
				gone[group] = true
			}
			for id := range have {
				if gone[groupOf(id)] {
					delete(have, id)
				}
			}
			for _, one := range answer.Songs {
				have[one["id"].(string)] = one
			}
			sent += len(answer.Songs)
			marks, token = answer.Marks, answer.Token
			if answer.Left == 0 {
				return sent
			}
			if len(answer.Songs) > songsAtOnce+100 {
				t.Fatal("too many at once", len(answer.Songs))
			}
		}
	}
	if sent := read(); sent != 4298 || len(have) != 4298 || have["s3"]["title"] != "新歌名" {
		t.Error("the first time everything comes, without hidden and switched-off songs", sent, len(have))
	}
	if len(s.snapshots.kept) != 0 {
		t.Error("nothing is kept once all is sent")
	}
	if sent := read(); sent != 0 {
		t.Error("nothing changed", sent)
	}
	songs[10]["playCount"] = 3
	if sent := read(); sent == 0 || sent > 30 || have["s10"]["playCount"] != 3.0 {
		t.Error("only what changed", sent)
	}
	songs = append(songs[:20], songs[21:]...)
	songs = append(songs, song{"id": "new", "title": "新的"})
	if sent := read(); sent > 40 || have["s20"] != nil || have["new"] == nil || len(have) != 4298 {
		t.Error("one gone, one new", sent, len(have))
	}
	// The same as in web/library.js.
	if groupOf("3VStt9qrHSSgeMwRvauK4k") != 903 {
		t.Error(groupOf("3VStt9qrHSSgeMwRvauK4k"))
	}
}

func TestCoversComeInOrder(t *testing.T) {
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch id := r.URL.Query().Get("id"); {
		case !strings.HasSuffix(strings.TrimSuffix(r.URL.Path, ".view"), "getCoverArt"):
			fmt.Fprint(w, `{"subsonic-response":{"status":"ok"}}`)
		case id == "al-good":
			w.Header().Set("Content-Type", "image/jpeg")
			fmt.Fprint(w, "good")
		case id == "" || id == "al-none":
			w.Header().Set("Content-Type", "image/webp")
			fmt.Fprint(w, "blue record")
		default:
			fmt.Fprint(w, `{"subsonic-response":{"status":"failed"}}`)
		}
	}))
	defer fake.Close()
	base, _ := url.Parse(fake.URL)
	s := &server{nav: &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}, proxy: httputil.NewSingleHostReverseProxy(base)}, online: &online{dir: t.TempDir(), list: map[string]found{}}}
	get := func(query string) (int, string, string) {
		w := httptest.NewRecorder()
		s.rest(w, httptest.NewRequest("GET", "/rest/getCoverArt.view?u=me&"+query, nil))
		return w.Code, w.Header().Get("Content-Type"), w.Body.String()
	}
	if _, _, body := get("id=al-good"); body != "good" {
		t.Error("Navidrome's cover", body)
	}
	if _, _, body := get("id=qc-song~al-good"); body != "good" {
		t.Error("the cover in the library goes first", body)
	}
	for _, id := range []string{"al-none", "qc-song", "qc-song~al-none", "al-gone"} {
		if code, _, _ := get("none=1&id=" + id); code != 404 {
			t.Error("the page draws it itself", id, code)
		}
		if code, kind, body := get("id=" + id); code != 200 || kind != "image/png" || !strings.HasPrefix(body, "\x89PNG") || len(body) > 20_000 {
			t.Error("others get a picture", id, code, kind, len(body))
		}
	}
	for _, one := range []struct {
		art   string
		fact  facts
		stray bool
		want  string
	}{
		{"mf-1", facts{Cover: true}, true, "mf-1"}, {"al-1", facts{}, false, "al-1"},
		{"al-1", facts{Cover: true}, false, "qc-x~al-1"}, {"al-1", facts{Cover: true}, true, "qc-x"}, {"", facts{}, false, "qc-x~"},
	} {
		if got := artOf("x", one.art, one.fact, one.stray); got != one.want {
			t.Error(one, got)
		}
	}
}
