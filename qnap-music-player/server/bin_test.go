package main

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestBinIsCheckedBeforeDeleting(t *testing.T) {
	ctx := context.Background()
	good := measure{Seconds: 320, Rate: 320_000}
	poor := measure{Seconds: 320, Rate: 128_000}
	setUp := func() *shelf {
		l := copiesOf(t, []rawSong{song("best", "a.mp3", 320), song("low", "b.mp3", 128)}, map[string]string{"best": "12", "low": "3"})
		l.probe = func(_ context.Context, path string) (measure, error) {
			if filepath.Base(path) == "a.mp3" {
				return good, nil
			}
			return poor, nil
		}
		l.play = func(context.Context, string) (float64, error) { return 320, nil }
		if err := l.clear(ctx, l.spare(), false); err != nil || !l.has(binName+"/b.mp3") {
			t.Fatal(err)
		}
		return l
	}
	age := func(l *shelf, days int) {
		l.bin[0].When = time.Now().AddDate(0, 0, -days).Format(binTime)
	}
	// Young files stay, old ones go.
	l := setUp()
	if age(l, 29); l.daily(ctx) != nil || !l.has(binName+"/b.mp3") {
		t.Error("too early", l.auto)
	}
	if age(l, 31); l.daily(ctx) != nil || l.has(binName+"/b.mp3") || len(l.bin) != 0 || !l.has("a.mp3") {
		t.Error("should be gone", l.auto, l.bin)
	}
	// Switched off, nothing goes.
	l = setUp()
	age(l, 400)
	if err := l.order(ctx, "bin-days", url.Values{"days": {"0"}}); err != nil {
		t.Fatal(err)
	}
	if l.daily(ctx); !l.has(binName + "/b.mp3") {
		t.Error("deleted although switched off")
	}
	// Whatever is wrong with the one kept, the other stays, also when told to empty.
	for name, c := range map[string]struct {
		spoil func(l *shelf)
		want  string
	}{
		"gone":       {func(l *shelf) { os.Remove(filepath.Join(l.root, "a.mp3")) }, "留下的那份读不了"},
		"not listed": {func(l *shelf) { l.catalog.raw[0].Missing = true; l.catalog.again() }, "留下的那份不在曲库里了"},
		"renamed":    {func(l *shelf) { l.catalog.raw[0].Title = "光辉岁月"; l.catalog.again() }, "歌名对不上"},
		"version":    {func(l *shelf) { l.catalog.raw[0].Title = "海阔天空 (Live)"; l.catalog.again() }, "歌名对不上"},
		"singer":     {func(l *shelf) { l.catalog.raw[0].Artist = "周杰伦"; l.catalog.again() }, "歌手对不上"},
		"length": {func(l *shelf) {
			l.probe = func(_ context.Context, path string) (measure, error) {
				return measure{Seconds: map[bool]float64{true: 300, false: 320}[filepath.Base(path) == "a.mp3"], Rate: 1}, nil
			}
		}, "时长对不上"},
		"worse": {func(l *shelf) {
			l.probe = func(_ context.Context, path string) (measure, error) {
				if filepath.Base(path) == "a.mp3" {
					return poor, nil
				}
				return good, nil
			}
		}, "留下的那份音质更差"},
		"lossy": {func(l *shelf) {
			l.probe = func(_ context.Context, path string) (measure, error) {
				return measure{Seconds: 320, Rate: 900_000, Lossless: filepath.Base(path) != "a.mp3"}, nil
			}
		}, "留下的那份音质更差"},
		"cut short": {func(l *shelf) { l.play = func(context.Context, string) (float64, error) { return 100, nil } }, "留下的那份放不完整"},
		"broken":    {func(l *shelf) { l.play = func(context.Context, string) (float64, error) { return 0, errors.New("x") } }, "留下的那份放不完整"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := setUp()
			age(l, 31)
			c.spoil(l)
			if _, err := l.expire(ctx); err != nil || !l.has(binName+"/b.mp3") || len(l.bin) != 1 || l.bin[0].Doubt != c.want {
				t.Fatalf("%v %+v", err, l.bin)
			}
			if l.empty(ctx, false); !l.has(binName + "/b.mp3") {
				t.Error("emptied without passing")
			}
			if l.empty(ctx, true); l.has(binName+"/b.mp3") || len(l.bin) != 0 {
				t.Error("the owner insisted")
			}
		})
	}
	// Stopped in the middle: nothing is deleted or blamed.
	l = setUp()
	age(l, 31)
	stopped, stop := context.WithCancel(ctx)
	l.play = func(context.Context, string) (float64, error) { stop(); return 0, stopped.Err() }
	if l.expire(stopped); !l.has(binName+"/b.mp3") || l.bin[0].Doubt != "" {
		t.Errorf("%+v", l.bin)
	}
}

// The one kept was itself cleared later: the last one of the row counts.
func TestBinFollowsTheRow(t *testing.T) {
	l := copiesOf(t, []rawSong{song("best", "a.flac", 900), song("mid", "b.mp3", 320)}, map[string]string{"best": "1", "mid": "22"})
	l.bin = []binned{{From: filepath.Join(l.root, "c.mp3"), Kept: filepath.Join(l.root, "gone.mp3")}, {From: filepath.Join(l.root, "gone.mp3"), Kept: filepath.Join(l.root, "a.flac")}}
	if one, _, ok := l.standing(l.bin[0]); !ok || one.ID != "best" {
		t.Error(one, ok)
	}
}

func TestMeasure(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	ctx, dir := context.Background(), t.TempDir()
	flac, mp3, cut := filepath.Join(dir, "a.flac"), filepath.Join(dir, "a.mp3"), filepath.Join(dir, "cut.flac")
	for _, args := range [][]string{{flac}, {"-b:a", "128k", mp3}} {
		if out, err := exec.Command("ffmpeg", append([]string{"-v", "error", "-f", "lavfi", "-i", "sine=d=20:r=44100"}, args...)...).CombinedOutput(); err != nil {
			t.Skip(string(out))
		}
	}
	raw, _ := os.ReadFile(flac)
	os.WriteFile(cut, raw[:len(raw)/3], 0o644)
	if got, err := probeFile(ctx, flac); err != nil || !got.Lossless || got.Seconds < 19 || got.Fine != 44100*16 {
		t.Errorf("%+v %v", got, err)
	}
	if got, err := probeFile(ctx, mp3); err != nil || got.Lossless || got.Rate < 120_000 || got.Rate > 140_000 {
		t.Errorf("%+v %v", got, err)
	}
	if seconds, err := playFile(ctx, mp3); err != nil || seconds < 19 || seconds > 21 {
		t.Error(seconds, err)
	}
	if seconds, _ := playFile(ctx, cut); seconds > 12 {
		t.Error("a cut file seems whole", seconds)
	}
}
