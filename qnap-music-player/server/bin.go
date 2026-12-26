package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Deleting for good what lies in the bin. Before a file goes, its stand-in is looked
// at once more: it is in the library, is the same song, sounds no worse and can be
// played to the end. A file that fails one of these stays, with the reason.

const (
	binDays  = 30
	binRound = 45 * time.Minute // for one day; the rest waits for the next
	lookPast = 7 * 24 * time.Hour
)

// measure is what a file really holds, whatever its name says.
type measure struct {
	Seconds  float64
	Rate     float64 // bits in a second, 0 when not known
	Lossless bool
	Fine     int // samples in a second times bits, for lossless ones
}

func (s *copies) days() int {
	s.nav.mu.Lock()
	defer s.nav.mu.Unlock()
	if s.nav.choices.BinDays == nil {
		return binDays
	}
	return *s.nav.choices.BinDays
}

func probeFile(ctx context.Context, path string) (measure, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "a:0",
		"-show_entries", "stream=codec_name,sample_rate,bits_per_raw_sample,bits_per_sample,bit_rate,duration:format=duration,bit_rate", "-of", "json", "file:"+path).Output()
	if err != nil {
		return measure{}, err
	}
	var answer struct {
		Streams []struct {
			Codec    string `json:"codec_name"`
			Hz       string `json:"sample_rate"`
			Raw      string `json:"bits_per_raw_sample"`
			Bits     int    `json:"bits_per_sample"`
			Rate     string `json:"bit_rate"`
			Duration string `json:"duration"`
		}
		Format struct {
			Duration string `json:"duration"`
			Rate     string `json:"bit_rate"`
		}
	}
	if err := json.Unmarshal(raw, &answer); err != nil || len(answer.Streams) == 0 {
		return measure{}, errors.New("no sound in it")
	}
	one := answer.Streams[0]
	value := func(texts ...string) float64 {
		for _, text := range texts {
			if number, err := strconv.ParseFloat(text, 64); err == nil && number > 0 {
				return number
			}
		}
		return 0
	}
	got := measure{Seconds: value(one.Duration, answer.Format.Duration), Rate: value(one.Rate, answer.Format.Rate)}
	got.Lossless = slices.Contains([]string{"flac", "alac", "ape", "wavpack", "tta", "tak", "wmalossless"}, one.Codec) ||
		strings.HasPrefix(one.Codec, "pcm_") || strings.HasPrefix(one.Codec, "dsd_")
	got.Fine = int(value(one.Hz)) * int(cmp.Or(value(one.Raw), float64(one.Bits), 16))
	if got.Seconds == 0 {
		return got, errors.New("no length")
	}
	return got, nil
}

// playFile decodes a file to its end and says how many seconds came out.
func playFile(ctx context.Context, path string) (float64, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "ffmpeg", append(append([]string{"-v", "quiet", "-nostdin", "-threads", "1"}, inputOf(path)...),
		"-map", "0:a:0", "-progress", "pipe:1", "-f", "null", "-")...).Output()
	if err != nil {
		return 0, err
	}
	seconds := 0.0
	for _, line := range strings.Split(string(raw), "\n") {
		if text, ok := strings.CutPrefix(strings.TrimSpace(line), "out_time_us="); ok {
			if number, err := strconv.ParseFloat(text, 64); err == nil {
				seconds = number / 1e6
			}
		}
	}
	return seconds, nil
}

// standing finds the song that stands in for a file of the bin now; the one kept
// then may have been cleared itself in favour of a better one.
func (s *copies) standing(one binned) (song rawSong, fact facts, ok bool) {
	s.mu.Lock()
	next := make(map[string]string, len(s.bin))
	for _, other := range s.bin {
		next[other.From] = other.Kept
	}
	s.mu.Unlock()
	found, songs := s.catalog.current()
	path := one.Kept
	for range 6 {
		at := slices.IndexFunc(songs, func(song rawSong) bool { return shown(song) == path && !song.Missing && !found[song.ID].Off })
		if at >= 0 {
			return songs[at], found[songs[at].ID], true
		}
		if path = next[path]; path == "" {
			break
		}
	}
	return rawSong{}, facts{}, false
}

// doubt says why a file must not be deleted, or "".
func (s *copies) doubt(ctx context.Context, one binned, played map[string]float64) string {
	song, fact, ok := s.standing(one)
	if !ok {
		return "留下的那份不在曲库里了"
	}
	path := song.full()
	if strings.HasSuffix(path, standIn) {
		return "留下的是整轨里的一段或特殊格式，请自己核对"
	}
	a, errA := os.Stat(one.To)
	b, errB := os.Stat(path)
	switch {
	case errA != nil:
		return "回收的这份读不了"
	case errB != nil || b.Size() == 0:
		return "留下的那份读不了"
	case os.SameFile(a, b):
		return "和留下的其实是同一个文件"
	}
	if a.Size() == b.Size() { // byte for byte: nothing more to ask
		x, errX := wholeSum(ctx, one.To)
		y, errY := wholeSum(ctx, path)
		if errX == nil && errY == nil && x == y {
			return ""
		}
	}
	s.nav.mu.Lock()
	apart := slices.Contains(s.nav.choices.Apart, pairOf(one.ID, song.ID))
	s.nav.mu.Unlock()
	version := func(title, path string) string {
		return strings.ToLower(versions.FindString(title + " " + repair(filepath.Base(path))))
	}
	mine := persons(one.Artist)
	switch {
	case apart:
		return "你说过不是同一首"
	case keyOf(plainTitle(one.Title)) != keyOf(plainTitle(fact.Title)) || version(one.Title, one.From) != version(fact.Title, path):
		return "歌名对不上"
	case len(mine) > 0 && len(fact.Artists) > 0 && !fact.Guess && !sameArtist(mine, fact.Artists):
		return "歌手对不上"
	}
	old := rawSong{Suffix: strings.TrimPrefix(filepath.Ext(one.From), ".")}
	if old.video() != song.video() {
		return "一份是视频，一份是歌"
	}
	gone, errA := s.probe(ctx, one.To)
	kept, errB := s.probe(ctx, path)
	switch {
	case errA != nil:
		return "回收的这份读不了，没法比较"
	case errB != nil:
		return "留下的那份读不了"
	case math.Abs(gone.Seconds-kept.Seconds) > 3:
		return "时长对不上"
	case gone.Lossless && !kept.Lossless, gone.Lossless && kept.Fine < gone.Fine,
		!gone.Lossless && !kept.Lossless && (gone.Rate == 0 || kept.Rate < gone.Rate*0.95):
		return "留下的那份音质更差"
	}
	seconds, known := played[path]
	if !known {
		var err error
		if seconds, err = s.play(ctx, path); err != nil {
			seconds = 0
		}
		played[path] = seconds
	}
	if math.Abs(seconds-kept.Seconds) > 3 {
		return "留下的那份放不完整"
	}
	return ""
}

// purge deletes files of the bin for good, and only those this program put there.
// Unless told not to look, it checks each one first and leaves the doubtful ones.
func (s *copies) purge(ctx context.Context, list []binned, look bool, until time.Time) (string, error) {
	away, doubts, failed := map[string]bool{}, map[string]string{}, ""
	played := map[string]float64{}
	var bytes int64
	deleted, late := 0, false
	for i, one := range list {
		if ctx.Err() != nil {
			break
		}
		if late = !until.IsZero() && time.Now().After(until); late {
			break
		}
		s.progress(i, len(list))
		if !strings.Contains(filepath.Clean(one.To), "/"+binName+"/") {
			continue
		}
		if !exists(one.To) {
			if exists(strings.SplitN(one.To, "/"+binName+"/", 2)[0]) {
				away[one.To] = true // somebody else deleted it
			} else {
				failed = "目录不在，可能是磁盘没有接上。"
			}
			continue
		}
		if look {
			reason := s.doubt(ctx, one, played)
			if ctx.Err() != nil {
				break
			}
			if doubts[one.To] = reason; reason != "" {
				continue
			}
		}
		if err := os.Remove(one.To); err != nil {
			failed = reasonOf(err)
			log.Print("清空：", err)
			continue
		}
		deleted, bytes = deleted+1, bytes+one.Size
		away[one.To] = true
		tidyUp(filepath.Dir(one.To))
	}
	now := time.Now().Format(binTime)
	unsure := 0
	s.mu.Lock()
	for i, one := range s.bin {
		if reason, looked := doubts[one.To]; looked && !away[one.To] {
			s.bin[i].Doubt, s.bin[i].Looked = reason, now
			unsure += yes(reason != "")
		}
	}
	s.mu.Unlock()
	err := s.strike(away)
	log.Printf("回收文件夹：真正删掉 %d 个文件，%d 个没通过核实", deleted, unsure)
	text := ""
	if deleted > 0 {
		text = fmt.Sprintf("真正删掉了 %d 首，腾出 %.1f GB。", deleted, float64(bytes)/1e9)
	}
	if unsure > 0 {
		text += fmt.Sprintf("%d 首没通过核实，没有删，原因写在回收站里。", unsure)
	}
	if failed != "" {
		text += "有些没有删掉：" + failed
	}
	if late {
		text += "剩下的明天接着核实。"
	}
	return text, err
}

// empty is the owner's order. The first time it checks; what it then left can be
// deleted all the same with doubtful.
func (s *copies) empty(ctx context.Context, doubtful bool) error {
	s.mu.Lock()
	list := slices.Clone(s.bin)
	s.mu.Unlock()
	if doubtful {
		list = slices.DeleteFunc(list, func(one binned) bool { return one.Doubt == "" })
	}
	text, err := s.purge(ctx, list, !doubtful, time.Time{})
	s.say(cmp.Or(text, "没有要删的。"))
	return err
}

// expire deletes what has been in the bin long enough.
func (s *copies) expire(ctx context.Context) (string, error) {
	days := s.days()
	if days <= 0 {
		return "", nil
	}
	now := time.Now()
	s.mu.Lock()
	list := slices.DeleteFunc(slices.Clone(s.bin), func(one binned) bool {
		since, err := time.ParseInLocation(binTime, one.When, time.Local)
		if err != nil || now.Sub(since) < time.Duration(days)*24*time.Hour {
			return true
		}
		looked, err := time.ParseInLocation(binTime, one.Looked, time.Local)
		return one.Doubt != "" && err == nil && now.Sub(looked) < lookPast // not every day anew
	})
	s.mu.Unlock()
	if len(list) == 0 {
		return "", nil
	}
	return s.purge(ctx, list, true, now.Add(binRound))
}

// daily is what happens by itself once a day.
func (s *copies) daily(ctx context.Context) error {
	var err error
	if s.wanted() {
		err = s.automatic(ctx)
	} else {
		s.mu.Lock()
		s.auto, s.autoAt = "", time.Now()
		s.mu.Unlock()
	}
	if ctx.Err() != nil {
		return err
	}
	text, other := s.expire(ctx)
	s.mu.Lock()
	s.auto += text
	s.said = s.auto
	s.mu.Unlock()
	if err != nil {
		return errors.New(s.auto)
	}
	return other
}

func (s *copies) setDays(form url.Values) error {
	days, err := strconv.Atoi(form.Get("days"))
	if err != nil || days < 0 || days > 3650 {
		return errors.New("天数不对。")
	}
	return s.nav.choose(func(c *choices) error { c.BinDays = &days; return nil })
}
