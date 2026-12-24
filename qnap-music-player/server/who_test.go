package main

import (
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestTheNasProvesItself(t *testing.T) {
	file := filepath.Join(t.TempDir(), "qnap", "who.key")
	fake := httptest.NewServer(nil) // knows nobody
	defer fake.Close()
	s := &server{nav: &navidrome{base: fake.URL, client: fake.Client()}, identity: &identity{file: file}}
	ask := func(path string) (int, string) {
		w := httptest.NewRecorder()
		s.rest(w, httptest.NewRequest("GET", path, nil))
		return w.Code, w.Body.String()
	}
	if code, body := ask("/rest/qnapWho"); code != 404 || strings.Contains(body, "secret") {
		t.Error("the secret is for listeners only", code, body)
	}
	secret, err := s.identity.get()
	if err != nil || len(secret) != 64 {
		t.Fatal(secret, err)
	}
	if code, body := ask("/rest/qnapWho?ask=abc"); code != 200 || !strings.Contains(body, proof(secret, "abc")) || strings.Contains(body, secret) || strings.Count(body, "subsonic-response") != 1 {
		t.Error(code, body)
	}
	if again, _ := (&identity{file: file}).get(); again != secret {
		t.Error("changed after a new start")
	}
	// The same as in Finder.kt.
	if got := proof("k", "abc"); got != "342e519ce0ad6c03a36b98eeb3f1d130db4813b9df4d1160eda488d712dc78ee" {
		t.Error(got)
	}
}
