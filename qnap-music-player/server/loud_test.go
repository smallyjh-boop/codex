package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestLoudnessIsMeasuredOnce(t *testing.T) {
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := "ok"
		if r.URL.Query().Get("p") != "right" {
			status = "failed"
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": map[string]any{"status": status}})
	}))
	defer fake.Close()
	file := filepath.Join(t.TempDir(), "loud.json")
	measured := []string{}
	songs := []rawSong{{ID: "a", Path: "a.mp3", LibraryPath: "/m", Size: 5}, {ID: "bad", Path: "bad.mp3", LibraryPath: "/m"}}
	fresh := func() *server {
		return &server{nav: &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}}, tracks: &tracks{}, catalog: &catalog{raw: songs},
			loudness: loudness{file: file, measure: func(_ context.Context, piece cut) (float64, error) {
				measured = append(measured, piece.audio)
				if piece.audio == "/m/bad.mp3" {
					return 0, errors.New("broken")
				}
				return -8.5, nil
			}}}
	}
	s := fresh()
	ask := func(ids, password string) (string, map[string]float64) {
		w := httptest.NewRecorder()
		s.rest(w, httptest.NewRequest("GET", "/rest/qnapLoudness.view?u=me&p="+password+"&ids="+ids, nil))
		var got struct {
			Response struct {
				Status string
				Loud   struct{ Levels map[string]float64 } `json:"qnapLoudness"`
			} `json:"subsonic-response"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		return got.Response.Status, got.Response.Loud.Levels
	}
	if status, _ := ask("a", "wrong"); status != "failed" || len(measured) != 0 {
		t.Error("wrong password was let in")
	}
	for range 2 {
		if _, got := ask("a,bad,unknown", "right"); len(got) != 1 || got["a"] != -8.5 {
			t.Error(got)
		}
	}
	if len(measured) != 2 {
		t.Error("measured again", measured)
	}
	s = fresh()
	if _, got := ask("a", "right"); got["a"] != -8.5 || len(measured) != 2 {
		t.Error("not kept", got, measured)
	}
	songs[0].Size = 6 // another file now
	if ask("a", "right"); len(measured) != 3 {
		t.Error("the new file was not measured")
	}
}

func TestMeasureLoudness(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	file := filepath.Join(t.TempDir(), "a.wav")
	// Five quiet seconds, then five that are 12 dB louder.
	if err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=1000:d=10,volume='if(lt(t,5),0.25,1)':eval=frame", file).Run(); err != nil {
		t.Fatal(err)
	}
	quiet, err := measureLoudness(context.Background(), cut{audio: file, start: 0, end: 5})
	if err != nil {
		t.Fatal(err)
	}
	louder, err := measureLoudness(context.Background(), cut{audio: file, start: 5})
	if err != nil || math.Abs(louder-quiet-12) > 0.6 {
		t.Error(quiet, louder, err)
	}
	if _, err := measureLoudness(context.Background(), cut{audio: file + "x"}); err == nil {
		t.Error("no such file")
	}
}
