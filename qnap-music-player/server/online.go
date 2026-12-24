package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// online compares the songs with the sources on the internet, one after the
// other in the background, and keeps what was found in qnap/online.json. It
// fills gaps (artist, album, year, cover, language, style); what the tags say
// stays. Songs without an artist that only fit by title wait for a yes or no.

const (
	isSure  = "sure" // the same recording
	isNear  = "near" // same song, another recording: only language and style count
	isOpen  = "ask"  // the owner should decide
	isWrong = "no"   // the owner said it is wrong
	isNone  = "none"
)

type found struct {
	State string `json:"state"`
	Key   string `json:"key"` // what was asked
	candidate
	Fix bool `json:"fix,omitempty"` // title and artist come from there
	// The model took the likeliest without being certain.
	Guess bool `json:"guess,omitempty"`
	Part  bool `json:"part,omitempty"` // a source was out of reach for long
	// For isOpen: who else it could be, the likeliest first, and whether the
	// model has been asked.
	Choices []candidate `json:"choices,omitempty"`
	Asked   bool        `json:"weighed,omitempty"`
	At      int64       `json:"at"`
}

type online struct {
	file, dir string
	sources   *sources
	nav       *navidrome
	catalog   *catalog
	wake      chan struct{}
	judge     func() bool // the model is there to decide
	// Other ways to write a title and an artist nobody knows, from the model.
	respell func(ctx context.Context, q question) []question
	clever  func() bool // there is a model to ask that

	mu     sync.Mutex
	list   map[string]found
	busy   bool
	done   int
	total  int
	dirty  bool
	covers sync.Mutex
}

func newOnline(data string, nav *navidrome, c *catalog) *online {
	o := &online{file: filepath.Join(data, "qnap", "online.json"), dir: filepath.Join(data, "qnap"), nav: nav, catalog: c,
		wake: make(chan struct{}, 1), list: map[string]found{}}
	o.sources = newSources(func(key string) bool {
		nav.mu.Lock()
		defer nav.mu.Unlock()
		return !slices.Contains(nav.choices.SourcesOff, key)
	})
	if raw, err := os.ReadFile(o.file); err == nil && json.Unmarshal(raw, &o.list) != nil {
		os.Rename(o.file, o.file+".broken")
		o.list = map[string]found{}
	}
	return o
}

func (o *online) snapshot() map[string]found {
	o.mu.Lock()
	defer o.mu.Unlock()
	return maps.Clone(o.list)
}

func (o *online) save() {
	o.mu.Lock()
	if !o.dirty {
		o.mu.Unlock()
		return
	}
	o.dirty = false
	list := maps.Clone(o.list)
	o.mu.Unlock()
	if err := writeFile(o.file, list); err != nil {
		log.Print("网上查到的信息存不了：", err)
	}
}

func (o *online) set(id string, value found) {
	value.At = time.Now().Unix()
	o.mu.Lock()
	o.list[id] = value
	o.dirty = true
	o.mu.Unlock()
}

func (o *online) poke() {
	select {
	case o.wake <- struct{}{}:
	default:
	}
}

func (o *online) paused() bool {
	o.nav.mu.Lock()
	defer o.nav.mu.Unlock()
	return o.nav.choices.OnlineOff
}

type question struct {
	id      string
	title   string
	artists []string
	album   string
	parts   []string // "A-B" where nobody knows which is the artist
	around  string   // folder and file name
	seconds float64
	gaps    int
}

func (q question) key() string { return keyOf(q.title + strings.Join(q.artists, "")) }

func ask(song rawSong, fact facts) question {
	q := question{id: song.ID, title: fact.Title, artists: fact.Artists, album: fact.Album, around: repair(song.Path + " " + song.Album), seconds: song.Duration}
	if len(q.artists) == 0 {
		q.gaps += 4
		if parts := split(fact.Title); len(parts) == 2 {
			q.parts = parts
		}
	}
	if q.album == "" {
		q.gaps += 2
	}
	if fact.Style == "" {
		q.gaps++
	}
	if fact.Year == 0 {
		q.gaps++
	}
	return q
}

const again = 60 * 24 * time.Hour // when a song nobody knew is asked for once more

func (o *online) waiting() []question {
	facts, songs := o.catalog.current()
	known := o.snapshot()
	var list []question
	for _, song := range songs {
		fact, ok := facts[song.ID]
		if !ok || fact.Kind != "" || fact.Off || fact.Double || song.Duration < 30 {
			continue
		}
		q := ask(song, fact)
		if old, ok := known[song.ID]; ok {
			fresh := time.Since(time.Unix(old.At, 0)) < again && !old.Part || time.Since(time.Unix(old.At, 0)) < 7*24*time.Hour
			if old.State == isOpen && len(old.Choices) == 0 { // from before several sources were compared
				list = append(list, q)
				continue
			}
			if old.State == isSure || old.State == isWrong || old.State == isNear && fresh || fresh && old.Key == q.key() {
				continue
			}
		}
		if keyOf(q.title) == "" {
			continue
		}
		list = append(list, q)
	}
	sort.SliceStable(list, func(a, b int) bool { return list[a].gaps > list[b].gaps })
	return list
}

func (o *online) run(ctx context.Context) {
	for {
		wait := time.Hour
		if !o.paused() {
			if later := o.pass(ctx); later {
				wait = 5 * time.Minute
			}
		}
		select {
		case <-ctx.Done():
			o.save()
			return
		case <-o.wake:
		case <-time.After(wait):
		}
	}
}

// pass goes through all songs once; it says whether some have to wait.
func (o *online) pass(ctx context.Context) (later bool) {
	list := o.waiting()
	o.mu.Lock()
	o.busy, o.done, o.total = len(list) > 0, 0, len(list)
	o.mu.Unlock()
	if len(list) == 0 {
		return false
	}
	log.Printf("上网核对：%d 首", len(list))
	saved, shown, new := time.Now(), time.Now(), 0
	same := map[string]found{} // several copies of one song are asked for once
	for _, q := range list {
		if ctx.Err() != nil || o.paused() {
			break
		}
		if !o.anyReady() {
			later = true
			break
		}
		key := fmt.Sprintf("%s|%.0f", q.key(), q.seconds)
		got, ok := same[key]
		if !ok {
			var err error
			if got, err = o.lookup(ctx, q); err != nil {
				later = true
				o.step()
				continue
			}
			same[key] = got
		}
		got.Key = q.key()
		o.set(q.id, got)
		if got.State != isNone {
			new++
		}
		o.step()
		if time.Since(saved) > 3*time.Minute {
			o.save()
			saved = time.Now()
		}
		if new > 0 && time.Since(shown) > 20*time.Minute { // players load the list again after this
			o.catalog.refresh()
			shown, new = time.Now(), 0
		}
	}
	o.save()
	o.mu.Lock()
	o.busy = false
	o.mu.Unlock()
	if new > 0 && ctx.Err() == nil {
		o.catalog.refresh()
	}
	return later
}

func (o *online) step() {
	o.mu.Lock()
	o.done++
	o.mu.Unlock()
}

func (o *online) anyReady() bool {
	return slices.ContainsFunc(sourceList, func(one *website) bool { return one.search != nil && o.sources.ready(one.Key) })
}

// lookup asks the sources until one knows the song. An error means that a source
// could not be asked, so "nobody knows it" would be wrong.
func (o *online) lookup(ctx context.Context, q question) (found, error) {
	title, artist := plainTitle(q.title), strings.Join(q.artists[:min(2, len(q.artists))], " ")
	if q.parts != nil {
		title, artist = q.parts[0], q.parts[1]
	}
	best := found{State: isNone}
	var all []candidate
	var missed error
	answered := false
	for _, one := range sourceList {
		if one.search == nil || !o.sources.enabled(one.Key) {
			continue
		}
		var list []candidate
		err := o.sources.use(ctx, one.Key, func() (err error) {
			list, err = one.search(ctx, o.sources, title, artist)
			return err
		})
		if err != nil {
			if best.Part = best.Part || o.sources.gone(one.Key); !o.sources.gone(one.Key) {
				missed = err
			}
			continue
		}
		answered = true
		all = append(all, list...)
		got := judge(q, list)
		if got.State == isSure {
			return got, nil
		}
		if rank(got.State) > rank(best.State) {
			got.Part = best.Part
			best = got
		}
	}
	if missed == nil && !answered {
		missed = errors.New("一个来源都连不上")
	}
	if best.State == isOpen {
		part := best.Part
		best = settle(q, all)
		best.Part = part
	}
	return best, missed
}

// settle decides whose song it is when the file only has a title: the title and
// the length fit, so what counts is how many sources say the same name, and
// whether the folder says it too. What stays open goes to the model, see ai.go.
func settle(q question, list []candidate) found {
	type voice struct {
		candidate
		from  map[string]bool
		close bool // to the second
		named bool // in the folder or the album
	}
	var voices []*voice
	around := keyOf(q.around)
	for _, one := range list {
		if judge(q, []candidate{one}).State != isOpen {
			continue
		}
		at := slices.IndexFunc(voices, func(other *voice) bool { return sameArtist(other.Artists, one.Artists) })
		if at < 0 {
			at = len(voices)
			voices = append(voices, &voice{candidate: one, from: map[string]bool{}})
		}
		v := voices[at]
		if collection.MatchString(v.Album) && !collection.MatchString(one.Album) {
			v.candidate = one
		}
		v.from[one.Source] = true
		v.close = v.close || max(one.Seconds-q.seconds, q.seconds-one.Seconds) <= 1
		for _, name := range one.Artists {
			key := keyOf(name)
			v.named = v.named || len([]rune(key)) > 1 && strings.Contains(around, key)
		}
	}
	if len(voices) == 0 {
		return found{State: isNone}
	}
	weight := func(v *voice) int { return yes(v.named)*100 + len(v.from)*10 + yes(v.close) }
	slices.SortStableFunc(voices, func(a, b *voice) int { return weight(b) - weight(a) })
	top := voices[0]
	got := found{State: isOpen, Fix: true, candidate: top.candidate}
	rival := len(voices) > 1
	switch {
	case top.named && !(rival && voices[1].named),
		len(top.from) > 1 && !(rival && len(voices[1].from) > 1),
		!rival && top.close && telling(q.title):
		got.State = isSure
		return got
	}
	for _, v := range voices[:min(6, len(voices))] {
		got.Choices = append(got.Choices, v.candidate)
	}
	return got
}

// telling: long enough that two different songs hardly share the title.
func telling(title string) bool {
	count := 0
	for _, r := range plainTitle(title) {
		if unicode.Is(unicode.Han, r) {
			count += 3
		} else if unicode.IsLetter(r) {
			count++
		}
	}
	return count >= 12
}

func rank(state string) int { return slices.Index([]string{isNone, isOpen, isNear, isSure}, state) }

var (
	versions   = regexp.MustCompile(`(?i)live|现场|remix|\bdj\b|dj版|伴奏|cover|翻唱|acoustic|不插电|demo|演唱会`)
	collection = regexp.MustCompile(`(?i)精选|合集|金曲|最好听|经典|珍藏|热歌|抖音|hits|best of|collection|群星|车载`)
)

// judge finds the candidate that is this song.
func judge(q question, list []candidate) found {
	best, points := found{State: isNone}, -1
	for _, one := range list {
		if len(one.Artists) == 0 || one.Title == "" {
			continue
		}
		gap := one.Seconds - q.seconds
		if gap < 0 {
			gap = -gap
		}
		if one.Seconds == 0 {
			gap = 999
		}
		got := found{State: isNone, candidate: one}
		named := len(q.artists) > 0
		switch {
		case named && sameTitle(q.title, one.Title) && sameArtist(q.artists, one.Artists):
			got.State = isNear
			if gap <= 5 && strings.EqualFold(versions.FindString(q.title), versions.FindString(one.Title)) {
				got.State = isSure
			}
		case named && len(q.artists) == 1 && gap <= 4 && sameTitle(q.artists[0], one.Title) && sameArtist([]string{q.title}, one.Artists):
			got.State, got.Fix = isSure, true // the file name was read the wrong way round
		case q.parts != nil && gap <= 8 && (sameTitle(q.parts[0], one.Title) && sameArtist(persons(q.parts[1]), one.Artists) ||
			sameTitle(q.parts[1], one.Title) && sameArtist(persons(q.parts[0]), one.Artists)):
			got.State, got.Fix = isSure, true
		case !named && gap <= 2 && sameTitle(q.title, one.Title) && !unknown.MatchString(strings.Join(one.Artists, "")):
			got.State, got.Fix = isOpen, true
		default:
			continue
		}
		score := rank(got.State) * 100
		if q.album != "" && keyOf(q.album) == keyOf(one.Album) {
			score += 20
		}
		if !collection.MatchString(one.Album) {
			score += 10
		}
		if gap <= 2 {
			score += 5
		}
		if score > points {
			best, points = got, score
		}
	}
	return best
}

// --- the owner's answers

func (o *online) review(offset, count int) (list []map[string]any, total int) {
	facts, songs := o.catalog.current()
	known := o.snapshot()
	list = []map[string]any{}
	for _, song := range songs {
		one, ok := known[song.ID]
		if !ok || one.State != isOpen || len(facts[song.ID].Artists) > 0 || o.pending(one) {
			continue
		}
		if total++; total <= offset || len(list) >= count {
			continue
		}
		list = append(list, map[string]any{"id": song.ID, "name": facts[song.ID].Title, "file": repair(filepath.Base(song.Path)), "title": one.Title,
			"artist": strings.Join(one.Artists, " / "), "album": one.Album, "source": sourceName(one.Source)})
	}
	return list, total
}

// pending: a program will decide it, so the owner need not.
func (o *online) pending(one found) bool {
	return len(one.Choices) == 0 && !o.paused() || !one.Asked && o.judge != nil && o.judge()
}

// open lists what the model should decide.
func (o *online) open() map[string]found {
	facts, _ := o.catalog.current()
	list := map[string]found{}
	for id, one := range o.snapshot() {
		if fact, ok := facts[id]; ok && one.State == isOpen && !one.Asked && len(one.Choices) > 0 && len(fact.Artists) == 0 && !fact.Off && !fact.Double {
			list[id] = one
		}
	}
	return list
}

// pick stores what the model said: the number of a choice, or 0; below zero it is
// only the likeliest one.
func (o *online) pick(picks map[string]int) {
	o.mu.Lock()
	for id, number := range picks {
		one, ok := o.list[id]
		if !ok || one.State != isOpen {
			continue
		}
		one.Asked = true
		if number < 0 {
			number, one.Guess = -number, true
		}
		if number > 0 && number <= len(one.Choices) {
			one.State, one.Fix, one.candidate, one.Choices = isSure, true, one.Choices[number-1], nil
		}
		o.list[id] = one
		o.dirty = true
	}
	o.mu.Unlock()
	o.save()
}

func (o *online) decide(ids []string, yes bool) error {
	o.mu.Lock()
	for _, id := range ids {
		if one, ok := o.list[id]; ok {
			if one.State = isWrong; yes {
				one.State, one.Fix, one.Guess = isSure, true, false
			}
			one.At = time.Now().Unix()
			o.list[id] = one
			o.dirty = true
		}
	}
	o.mu.Unlock()
	o.save()
	return o.catalog.again()
}

func (o *online) summary() map[string]any {
	counts := map[string]int{}
	known := o.snapshot()
	facts, _ := o.catalog.current()
	for id, one := range known {
		if fact, ok := facts[id]; ok && !(one.State == isOpen && (len(fact.Artists) > 0 || o.pending(one))) {
			counts[one.State]++
		}
	}
	list := []map[string]any{}
	rests := o.sources.resting()
	for _, one := range sourceList {
		list = append(list, map[string]any{"key": one.Key, "name": one.Name, "official": one.Official, "on": o.sources.enabled(one.Key), "rests": rests[one.Key]})
	}
	paused := o.paused()
	o.mu.Lock()
	defer o.mu.Unlock()
	return map[string]any{"on": !paused, "busy": o.busy, "done": o.done, "total": o.total, "sources": list,
		"found": counts[isSure], "near": counts[isNear], "ask": counts[isOpen], "none": counts[isNone]}
}

// --- covers

const coverMark = "qc-"

func (s *server) cover(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	id, ours := strings.CutPrefix(r.Form.Get("id"), coverMark)
	if !ours {
		return false
	}
	o := s.online
	o.mu.Lock()
	one := o.list[id]
	o.mu.Unlock()
	if !s.nav.allowed(query) || one.Cover == "" {
		http.NotFound(w, r)
		return true
	}
	size := "300"
	if wanted, _ := strconv.Atoi(r.Form.Get("size")); wanted == 0 || wanted > 320 {
		if size = "500"; one.Source == "itunes" {
			size = "600"
		}
	}
	path, err := o.picture(r.Context(), strings.ReplaceAll(one.Cover, "{size}", size))
	if err != nil {
		http.NotFound(w, r)
		return true
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "public, max-age=2592000")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, path)
	return true
}

const coverSpace = 1 << 30 // pictures beyond this are dropped, oldest first

func (o *online) picture(ctx context.Context, address string) (string, error) {
	sum := fnv.New64a()
	sum.Write([]byte(address))
	path := filepath.Join(o.dir, "covers", strconv.FormatUint(sum.Sum64(), 36)+".img")
	if _, err := os.Stat(path); err == nil {
		return path, nil
	}
	raw, err := o.sources.get(ctx, address, "", "")
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(http.DetectContentType(raw), "image/") {
		return "", errors.New("不是图片")
	}
	o.covers.Lock()
	defer o.covers.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(path+".new", raw, 0o644); err != nil {
		return "", err
	}
	return path, os.Rename(path+".new", path)
}

func (o *online) prune() {
	dir := filepath.Join(o.dir, "covers")
	entries, _ := os.ReadDir(dir)
	var files []os.FileInfo
	var size int64
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil {
			files = append(files, info)
			size += info.Size()
		}
	}
	slices.SortFunc(files, func(a, b os.FileInfo) int { return a.ModTime().Compare(b.ModTime()) })
	for _, file := range files {
		if size <= coverSpace {
			return
		}
		os.Remove(filepath.Join(dir, file.Name()))
		size -= file.Size()
	}
}

// --- lyrics

type lyricLine struct {
	Start *int64 `json:"start,omitempty"`
	Value string `json:"value"`
}

type lyrics struct {
	DisplayArtist string      `json:"displayArtist,omitempty"`
	DisplayTitle  string      `json:"displayTitle,omitempty"`
	Lang          string      `json:"lang"`
	Offset        int64       `json:"offset,omitempty"`
	Synced        bool        `json:"synced"`
	Line          []lyricLine `json:"line"`
}

var stamps = regexp.MustCompile(`^\s*((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+)(.*)$`)
var stampOne = regexp.MustCompile(`\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]`)
var wordStamps = regexp.MustCompile(`<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>`)
var headers = regexp.MustCompile(`^\s*\[[a-zA-Z]+:.*\]\s*$`)

func parseLyrics(text string) lyrics {
	result := lyrics{Lang: "xxx", Line: []lyricLine{}}
	var plain []lyricLine
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r", "\n"), "\n") {
		if parts := stamps.FindStringSubmatch(line); parts != nil {
			for _, one := range stampOne.FindAllStringSubmatch(parts[1], -1) {
				minutes, _ := strconv.ParseInt(one[1], 10, 64)
				seconds, _ := strconv.ParseInt(one[2], 10, 64)
				part, _ := strconv.ParseInt((one[3] + "000")[:3], 10, 64)
				at := (minutes*60+seconds)*1000 + part
				result.Line = append(result.Line, lyricLine{&at, strings.TrimSpace(wordStamps.ReplaceAllString(parts[2], ""))})
			}
		} else if !headers.MatchString(line) && strings.TrimSpace(line) != "" {
			plain = append(plain, lyricLine{Value: strings.TrimSpace(line)})
		}
	}
	if len(result.Line) == 0 {
		result.Line = append(result.Line, plain...)
		return result
	}
	result.Synced = true
	sort.SliceStable(result.Line, func(a, b int) bool { return *result.Line[a].Start < *result.Line[b].Start })
	return result
}

func (s *server) lyrics(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	id := r.Form.Get("id")
	if r.Form.Get("f") != "json" || id == "" {
		return false
	}
	query.Set("id", id)
	var own struct {
		LyricsList struct{ StructuredLyrics []lyrics }
	}
	if !s.nav.ask("getLyricsBySongId", query, &own) {
		return false // not this account's song, or no such song
	}
	list := []lyrics{}
	for _, one := range own.LyricsList.StructuredLyrics { // in the file or next to it
		if len(one.Line) == 0 {
			continue
		}
		for i := range one.Line {
			one.Line[i].Value = repair(one.Line[i].Value)
		}
		list = append(list, one)
	}
	if len(list) == 0 {
		if text := s.online.words(r.Context(), id); text != "" {
			if one := parseLyrics(text); len(one.Line) > 0 {
				list = append(list, one)
			}
		}
	}
	answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion,
		"lyricsList": map[string]any{"structuredLyrics": list}}})
	return true
}

var nameOnly = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

const nobody = "-" // in place of lyrics: not even the model could help to find them

// words gets the lyrics once and keeps them; an empty file means nobody has them.
func (o *online) words(ctx context.Context, id string) string {
	if !nameOnly.MatchString(id) {
		return ""
	}
	helped := o.respell != nil && o.clever()
	path := filepath.Join(o.dir, "lyrics", id+".lrc")
	tried := false // without the model
	if raw, err := os.ReadFile(path); err == nil {
		if len(raw) > len(nobody) {
			return string(raw)
		}
		if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) < again {
			if tried = len(raw) == 0; !tried || !helped {
				return ""
			}
		}
	}
	facts, songs := o.catalog.current()
	at := slices.IndexFunc(songs, func(one rawSong) bool { return one.ID == id })
	if at < 0 || facts[id].Kind != "" || o.paused() {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	q := ask(songs[at], facts[id])
	o.mu.Lock()
	one, known := o.list[id]
	o.mu.Unlock()
	complete := true
	text := ""
	if !tried {
		if !known || one.State == isNone || one.State == isWrong {
			if got, err := o.lookup(ctx, q); err != nil {
				complete = false
				one = got
			} else if one = got; !known {
				got.Key = q.key()
				o.set(id, got)
			}
		}
		var whole bool
		text, whole = o.wordsOf(ctx, q, one)
		complete = complete && whole
	}
	// The name may be wrong. The model never writes lyrics, it only says what to look for.
	if text == "" && helped && complete {
		others := o.respell(ctx, q)
		if others == nil {
			helped = false // it did not answer: another time
		}
		for _, other := range others {
			got, err := o.lookup(ctx, other)
			var whole bool
			text, whole = o.wordsOf(ctx, other, got)
			complete = complete && whole && err == nil
			if text != "" {
				break
			}
		}
	}
	if text != "" || complete {
		kept := text
		if kept == "" && helped {
			kept = nobody
		}
		os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte(kept), 0o644); err != nil {
			log.Print("歌词存不了：", err)
		}
	}
	return text
}

// wordsOf asks where the song was found, then lrclib; false: somebody could not be asked.
func (o *online) wordsOf(ctx context.Context, q question, one found) (text string, complete bool) {
	complete = true
	if one.State == isSure || one.State == isNear && one.Seconds > 0 && one.Seconds-q.seconds < 12 && q.seconds-one.Seconds < 12 {
		for _, from := range sourceList {
			if from.Key != one.Source || from.lyrics == nil {
				continue
			}
			if err := o.sources.use(ctx, from.Key, func() (err error) {
				text, err = from.lyrics(ctx, o.sources, one.Ref)
				return err
			}); err != nil {
				complete = false
			}
		}
	}
	if len(parseLyrics(text).Line) < 4 && len(q.artists) > 0 && o.sources.enabled("lrclib") {
		if err := o.sources.use(ctx, "lrclib", func() error {
			other, err := o.sources.lrclib(ctx, plainTitle(q.title), q.artists[0], q.seconds)
			if other != "" {
				text = other
			}
			return err
		}); err != nil {
			complete = false
		}
	}
	return text, complete
}

// answers from the settings; form holds what was pressed.
func (o *online) order(order string, form url.Values) error {
	switch order {
	case "online-on", "online-off":
		if err := o.nav.choose(func(c *choices) error { c.OnlineOff = order == "online-off"; return nil }); err != nil {
			return err
		}
	case "source-on", "source-off":
		key := form.Get("name")
		if !slices.ContainsFunc(sourceList, func(one *website) bool { return one.Key == key }) {
			return errors.New("没有这个来源。")
		}
		if err := o.nav.choose(func(c *choices) error {
			c.SourcesOff = slices.DeleteFunc(slices.Clone(c.SourcesOff), func(one string) bool { return one == key })
			if order == "source-off" {
				c.SourcesOff = append(c.SourcesOff, key)
			}
			return nil
		}); err != nil {
			return err
		}
	case "online-yes", "online-no":
		return o.decide(form["id"], order == "online-yes")
	}
	o.poke()
	return nil
}
