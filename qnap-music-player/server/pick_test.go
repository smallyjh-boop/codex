package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// model answers every question with the next of these.
func model(t *testing.T, a *ai, answers ...string) *[]string {
	t.Helper()
	questions := &[]string{}
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		content := answers[min(len(*questions), len(answers)-1)]
		*questions = append(*questions, string(body))
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": content}}}, "usage": map[string]any{"total_tokens": 10}})
	}))
	t.Cleanup(service.Close)
	if err := a.order(context.Background(), "ai-set", url.Values{"url": {service.URL}, "model": {"m"}, "limit": {"100"}}); err != nil {
		t.Fatal(err)
	}
	return questions
}

func TestAINames(t *testing.T) {
	songs := untagged("歌一", "歌一", "歌三", "歌四")
	for i := range songs {
		songs[i].ID, songs[i].Duration = fmt.Sprint("s", i), 200
	}
	songs[0].Artist, songs[1].Artist, songs[2].Artist, songs[3].Artist = "某某乐手", "Mou Mou Yue Shou", "路人", "另一位"
	_, a := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
	var items []string
	for i, one := range a.waiting() {
		name := map[string]string{"Mou Mou Yue Shou": "某某乐手", "某某乐手": "Mou Mou Yue Shou", "路人": "曲库里没有的人"}[one.Artist]
		if one.what == askName && name != "" {
			items = append(items, fmt.Sprintf(`{"n":%d,"name":"%s"}`, i+1, name))
		}
	}
	model(t, a, `{"items":[`+strings.Join(items, ",")+`]}`)
	if err := a.run(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	one, two := a.catalog.found["s0"], a.catalog.found["s1"]
	if one.Artists[0] != two.Artists[0] {
		t.Error("still two artists", one.Artists, two.Artists)
	}
	if one.Double || two.Double {
		t.Error("a guess made a file look like a spare copy")
	}
	if got := a.catalog.found["s2"].Artists[0]; got != "路人" {
		t.Error("an invented artist:", got)
	}
	for _, one := range a.waiting() {
		if one.what == askName {
			t.Error("asked again about", one.Artist)
		}
	}
	a.order(context.Background(), "ai-forget", nil)
	if a.catalog.found["s0"].Artists[0] == a.catalog.found["s1"].Artists[0] {
		t.Error("cannot be undone")
	}
}

func TestPick(t *testing.T) {
	songs := untagged("歌一", "歌二", "歌三", "歌四", "歌五", "歌六")
	form := url.Values{"u": {"me"}, "kind": {"day"}, "day": {"2026-12-24"}, "known": {"2"}, "about": {"爱听民谣"}}
	for i := range songs {
		songs[i].ID = fmt.Sprint("s", i)
		songs[i].Artist = "无名甲"
		form.Add("id", songs[i].ID)
	}
	form.Add("id", "someone-elses")
	_, a := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
	nav := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("u") != "me" {
			w.WriteHeader(401)
			return
		}
		w.Write([]byte(`{"subsonic-response":{"status":"ok"}}`))
	}))
	defer nav.Close()
	s := &server{nav: &navidrome{base: nav.URL, client: nav.Client(), known: map[string]time.Time{}}, ai: a}
	post := func(form url.Values) string {
		r := httptest.NewRequest("POST", "/rest/qnapPick.view", strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		s.rest(w, r)
		return w.Body.String()
	}
	if got := post(form); !strings.Contains(got, "failed") {
		t.Error("answered without a model", got)
	}
	questions := model(t, a, `{"lists":[{"name":"冬 夜","detail":"慢一点","pick":[3,1,3,99,-1,2]},{"name":"太少","pick":[1]}]}`)
	got := post(form)
	if !strings.Contains(got, `"ids":["s2","s0","s1"]`) || strings.Contains(got, "太少") {
		t.Error(got)
	}
	if q := (*questions)[0]; !strings.Contains(q, "歌一") || !strings.Contains(q, "爱听民谣") || strings.Contains(q, "someone-elses") {
		t.Error(q)
	}
	if post(form) != got || len(*questions) != 1 {
		t.Error("the same day was asked twice", len(*questions))
	}
	form.Set("kind", "wish")
	form.Set("text", "下雨天")
	if got := post(form); !strings.Contains(got, "s2") || len(*questions) != 2 {
		t.Error(got)
	}
	form.Set("u", "stranger")
	if got := post(form); !strings.Contains(got, "failed") || len(*questions) != 2 {
		t.Error("a stranger used the model", got)
	}
	form.Set("u", "me")
	a.order(context.Background(), "ai-picks-off", nil)
	if got := post(form); !strings.Contains(got, "failed") || len(*questions) != 2 {
		t.Error("asked although switched off", got)
	}
}
