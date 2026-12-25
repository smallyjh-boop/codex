package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAnotherDeviceGoesOn(t *testing.T) {
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query, body := r.URL.Query(), map[string]any{"status": "ok"}
		if query.Get("p") != "right" {
			body["status"] = "failed"
		} else if strings.HasSuffix(r.URL.Path, "getSong") {
			if id := query.Get("id"); id == "gone" {
				body["status"] = "failed"
			} else {
				body["song"] = map[string]any{"id": id, "title": "歌 " + id, "duration": 200}
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": body})
	}))
	defer fake.Close()
	file := filepath.Join(t.TempDir(), "qnap", "places.json")
	fresh := func() *server {
		return &server{nav: &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}},
			catalog: &catalog{found: map[string]facts{"b": {Title: "改过的歌名"}}}, places: places{file: file}}
	}
	s := fresh()
	type other struct {
		Device, Name string
		Song         map[string]any
		Songs        []map[string]any
		Ids          []string
		Index        int
		Position     float64
		Playing      bool
	}
	ask := func(user string, pairs ...string) (string, *other) {
		form := url.Values{"u": {user}, "p": {"right"}}
		for i := 0; i < len(pairs); i += 2 {
			form.Set(pairs[i], pairs[i+1])
		}
		r := httptest.NewRequest("POST", "/rest/qnapPlace.view", strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		s.rest(w, r)
		var got struct {
			Response struct {
				Status string
				Place  struct{ Other *other } `json:"qnapPlace"`
			} `json:"subsonic-response"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err, w.Body.String())
		}
		return got.Response.Status, got.Response.Place.Other
	}
	if status, _ := ask("me", "device", "pc", "p", "wrong"); status != "failed" {
		t.Error("wrong password was let in")
	}
	if _, got := ask("me", "device", "phone"); got != nil {
		t.Error("nothing was played yet", got)
	}
	ask("me", "device", "pc", "name", "电脑", "songs", "a,gone,b,c", "index", "2", "position", "61.5", "playing", "true", "every", "60")
	_, got := ask("Me", "device", "phone")
	if got == nil || got.Name != "电脑" || got.Song["title"] != "改过的歌名" || got.Position < 61 || got.Position > 63 || !got.Playing || len(got.Ids) != 4 || got.Index != 2 {
		t.Fatalf("%+v", got)
	}
	if _, got = ask("me", "device", "watch", "songs", "all"); got == nil || len(got.Songs) != 3 || got.Index != 1 || got.Songs[1]["id"] != "b" {
		t.Errorf("a song that is gone has to be left out: %+v", got)
	}
	if _, got := ask("me", "device", "pc"); got != nil {
		t.Error("a device is offered its own place")
	}
	if _, got := ask("you", "device", "phone"); got != nil {
		t.Error("somebody else's place")
	}
	ask("me", "device", "pc", "index", "3", "position", "500", "playing", "false") // the end of the last song
	if _, got := ask("me", "device", "phone"); got != nil {
		t.Error("heard to the end", got)
	}
	ask("me", "device", "pc", "index", "0", "position", "500", "playing", "false") // the queue is known
	s = fresh()                                                                    // and all of it after a restart
	if _, got := ask("me", "device", "phone"); got == nil || got.Song["id"] != "a" || got.Position != 197 || got.Playing {
		t.Errorf("%+v", got)
	}
	ask("me", "device", "phone", "songs", "a", "index", "0", "position", "3", "playing", "true")
	if _, got := ask("me", "device", "phone"); got != nil {
		t.Error("used last itself, so nothing to go on from")
	}
	ask("me", "device", "new", "index", "9", "position", "3")
	ask("me", "device", "pc", "index", "9", "position", "3")
	if _, got := ask("me", "device", "pc"); got == nil || got.Device != "phone" {
		t.Errorf("a place outside the queue: %+v", got)
	}
	s.places.users["me"][0].At = time.Now().Add(-8 * 24 * time.Hour)
	if _, got := ask("me", "device", "pc"); got != nil {
		t.Error("a week old")
	}
}
