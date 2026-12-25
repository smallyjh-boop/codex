package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// catalog holds the clean information for every song (see tidy.go) and puts it
// into Navidrome's answers, so the phone, PC, watch and web all show the same.

type catalog struct {
	file, editFile string
	nav            *navidrome

	mu      sync.Mutex
	raw     []rawSong
	found   map[string]facts
	edits   map[string]edit
	report  report
	version string
	busy    bool
	more    func() learned         // what the internet and the model said
	gone    func() map[string]bool // songs moved away as copies
	pins    func() map[string]pin  // songs whose files were renamed
}

func newCatalog(data string, nav *navidrome) *catalog {
	c := &catalog{file: filepath.Join(data, "qnap", "songs.json"), editFile: filepath.Join(data, "qnap", "edits.json"),
		nav: nav, found: map[string]facts{}, edits: map[string]edit{}, busy: true}
	if raw, err := os.ReadFile(c.editFile); err == nil {
		if err := json.Unmarshal(raw, &c.edits); err != nil {
			log.Print("手动修改的记录读不了：", err)
			os.Rename(c.editFile, c.editFile+".broken") // never written over
			c.edits = map[string]edit{}
		}
	}
	var stored struct {
		Version string
		Report  report
		Songs   map[string]facts
	}
	if raw, err := os.ReadFile(c.file); err == nil && json.Unmarshal(raw, &stored) == nil && stored.Songs != nil {
		c.found, c.report, c.version = stored.Songs, stored.Report, stored.Version
	}
	return c
}

func writeFile(path string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".new", raw, 0o644); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

// expect says that new information is on its way, so players ask again soon.
func (c *catalog) expect(busy bool) {
	c.mu.Lock()
	c.busy = busy
	c.mu.Unlock()
}

// update reads all songs from Navidrome and works everything out again.
func (c *catalog) update(ctx context.Context) error {
	defer c.expect(false)
	songs, err := c.read(ctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.raw = songs
	return c.compute()
}

func (c *catalog) read(ctx context.Context) ([]rawSong, error) {
	const size = 2000
	var songs []rawSong
	for start := 0; ctx.Err() == nil; start += size {
		var page []rawSong
		if err := c.nav.call("GET", fmt.Sprintf("/api/song?_start=%d&_end=%d&_sort=id&_order=ASC", start, start+size), nil, &page); err != nil {
			return nil, err
		}
		for _, song := range page {
			if !song.Missing {
				songs = append(songs, song)
			}
		}
		if len(page) < size {
			break
		}
	}
	return songs, ctx.Err()
}

// inherit gives what was corrected by hand to the copy that stays.
func (c *catalog) inherit(moves []move) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := maps.Clone(c.edits)
	for _, one := range moves {
		if old, ok := next[one.drop]; ok && next[one.into] == (edit{}) {
			next[one.into] = old
		}
	}
	if maps.Equal(next, c.edits) {
		return nil
	}
	if err := writeFile(c.editFile, next); err != nil {
		return err
	}
	c.edits = next
	return nil
}

// again works everything out with changed settings.
func (c *catalog) again() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.compute()
}

func (c *catalog) refresh() {
	if err := c.again(); err != nil {
		log.Print("曲库整理：", err)
	}
}

// count says how many songs of a folder are listed: Navidrome's own number can lag behind.
func (c *catalog) count(item folder) int {
	found, songs := c.current()
	other := filepath.Join(c.nav.data, "tracks", item.key()) + "/"
	count := 0
	for _, song := range songs {
		if path := song.full(); !found[song.ID].Off && (strings.HasPrefix(path, item.Path+"/") || strings.HasPrefix(path, other)) {
			count++
		}
	}
	return count
}

// apart are the pairs the owner called different songs.
func (c *catalog) apart() map[string]bool {
	c.nav.mu.Lock()
	defer c.nav.mu.Unlock()
	list := map[string]bool{}
	for _, pair := range c.nav.choices.Apart {
		list[pair] = true
	}
	return list
}

// compute needs the lock.
func (c *catalog) compute() error {
	var more learned
	if c.more != nil {
		more = c.more()
	}
	more.apart = c.apart()
	if c.pins != nil {
		more.pins = c.pins()
	}
	var off []string
	for _, item := range c.nav.folderList() {
		if item.Off {
			off = append(off, item.Path+"/", filepath.Join(c.nav.data, "tracks", item.key())+"/")
		}
	}
	// A song that is not listed must not hide another copy of it.
	songs := slices.Clone(c.raw)
	var gone map[string]bool
	if c.gone != nil {
		gone = c.gone()
	}
	for i, song := range songs {
		songs[i].off = gone[song.ID] || slices.ContainsFunc(off, func(place string) bool { return strings.HasPrefix(song.full(), place) })
	}
	found, result := tidyAll(songs, c.edits, more)
	for _, song := range songs {
		if song.off {
			fact := found[song.ID]
			fact.Off = true
			found[song.ID] = fact
		}
	}
	raw, _ := json.Marshal(found) // keys come sorted, so equal content gives an equal sum
	sum := fnv.New64a()
	sum.Write(raw)
	version := strconv.FormatUint(sum.Sum64(), 36)
	if version == c.version {
		c.found, c.report = found, result
		return nil
	}
	c.found, c.report, c.version = found, result, version
	log.Printf("曲库整理：%d 首，从文件名认出歌手 %d 首，还不知道歌手 %d 首，网上核对到 %d 首", result.Songs, result.Named, result.Nameless, result.Online)
	return writeFile(c.file, map[string]any{"Version": version, "Report": result, "Songs": found})
}

func (c *catalog) summary() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return map[string]any{"version": c.version, "busy": c.busy, "report": c.report,
		"styles": styles, "languages": languages, "kinds": kinds, "scenes": scenes}
}

// change stores what the owner set by hand; empty fields stay as they are. A long
// list comes in several requests, all but the last with more.
func (c *catalog) change(ids []string, wanted edit, reset, more, whole bool) error {
	for _, field := range []struct {
		value string
		list  []string
	}{{wanted.Style, styles}, {wanted.Language, languages}, {wanted.Kind, kinds}} {
		if field.value != "" && !slices.Contains(field.list, field.value) {
			return errors.New("没有这个分类。")
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.raw) == 0 {
		return errors.New("曲库还在整理，请过一会儿再改。")
	}
	next := make(map[string]edit, len(c.edits))
	for id, old := range c.edits {
		next[id] = old
	}
	for _, id := range ids {
		if _, ok := c.found[id]; !ok {
			continue
		}
		if reset {
			delete(next, id)
			continue
		}
		item := next[id]
		for _, pair := range [][2]*string{{&item.Title, &wanted.Title}, {&item.Artist, &wanted.Artist}, {&item.Album, &wanted.Album},
			{&item.Style, &wanted.Style}, {&item.Language, &wanted.Language}, {&item.Kind, &wanted.Kind}} {
			if text := strings.TrimSpace(*pair[1]); text != "" {
				*pair[0] = text
			}
		}
		if item != (edit{}) {
			next[id] = item
		}
	}
	if whole && len(ids) > 0 { // style and language for all songs of the artist
		if fact := c.found[ids[0]]; len(fact.Artists) > 0 {
			key := artistMark + keyOf(fact.Artists[0])
			rule := edit{Style: first(wanted.Style, next[key].Style), Language: first(wanted.Language, next[key].Language)}
			if reset {
				delete(next, key)
			} else if rule != (edit{}) {
				next[key] = rule
			}
		}
	}
	if err := writeFile(c.editFile, next); err != nil {
		return err
	}
	c.edits = next
	if more {
		return nil
	}
	return c.compute()
}

// edit changes information by hand, for the administrator. It is part of /rest/
// because that is all the phone and PC programs can reach.
func (s *server) edit(w http.ResponseWriter, r *http.Request) {
	query := credentials(r)
	reply := func(problem string) {
		value := map[string]any{"status": "ok", "version": apiVersion}
		if problem != "" {
			value["status"], value["error"] = "failed", map[string]any{"code": 0, "message": problem}
		}
		answer(w, http.StatusOK, map[string]any{"subsonic-response": value})
	}
	if !s.nav.allowed(query) {
		reply("请重新登录。")
		return
	}
	if _, admin := s.nav.isAdmin(query); !admin {
		reply("只有管理员可以改歌曲信息。")
		return
	}
	form := r.Form
	wanted := edit{form.Get("title"), form.Get("artist"), form.Get("album"), form.Get("style"), form.Get("language"), form.Get("kind")}
	if err := s.catalog.change(form["id"], wanted, form.Get("reset") == "true", form.Get("more") == "true", form.Get("whole") == "true"); err != nil {
		reply(err.Error())
		return
	}
	reply("")
}

// --- putting it into Navidrome's answers

const songMethods = " search3 search2 getSong getAlbum getPlaylist getStarred2 getStarred getRandomSongs getSongsByGenre" +
	" getSimilarSongs getSimilarSongs2 getTopSongs getNowPlaying getPlayQueue getMusicDirectory "

type recorder struct {
	head http.Header
	code int
	body bytes.Buffer
}

func (r *recorder) Header() http.Header         { return r.head }
func (r *recorder) WriteHeader(code int)        { r.code = code }
func (r *recorder) Write(b []byte) (int, error) { return r.body.Write(b) }

func (c *catalog) serve(w http.ResponseWriter, r *http.Request, next http.Handler) {
	zipped := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
	r.Header.Del("Accept-Encoding")
	got := &recorder{head: http.Header{}, code: http.StatusOK}
	next.ServeHTTP(got, r)
	body := got.body.Bytes()
	if strings.Contains(got.head.Get("Content-Type"), "json") && got.head.Get("Content-Encoding") == "" {
		var value any
		reader := json.NewDecoder(bytes.NewReader(body))
		reader.UseNumber()
		if reader.Decode(&value) == nil {
			c.mu.Lock()
			found := c.found // replaced as a whole, never changed
			c.mu.Unlock()
			// The player needs full pages and leaves out songs of switched-off
			// folders itself; a playlist keeps its order for changes.
			ours := r.URL.Query().Get("c") == "QnapMusicWeb" || strings.Contains(r.URL.Path, "Playlist")
			value = improve(value, found, !ours)
			if better, err := json.Marshal(value); err == nil {
				body = better
			}
		}
	}
	for key, values := range got.head {
		w.Header()[key] = values
	}
	send(w, got.code, body, zipped)
}

func send(w http.ResponseWriter, code int, body []byte, zipped bool) {
	head := w.Header()
	if zipped && len(body) > 1400 && head.Get("Content-Encoding") == "" {
		var small bytes.Buffer
		writer, _ := gzip.NewWriterLevel(&small, gzip.BestSpeed)
		writer.Write(body)
		writer.Close()
		body = small.Bytes()
		head.Set("Content-Encoding", "gzip")
		head.Add("Vary", "Accept-Encoding")
	}
	head.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(code)
	w.Write(body)
}

func improve(value any, found map[string]facts, drop bool) any {
	switch item := value.(type) {
	case []any:
		kept := item[:0]
		for _, one := range item {
			if song, ok := one.(map[string]any); ok && drop {
				if id, ok := song["id"].(string); ok && found[id].Off {
					continue
				}
			}
			kept = append(kept, improve(one, found, drop))
		}
		return kept
	case map[string]any:
		if id, ok := item["id"].(string); ok {
			if fact, ok := found[id]; ok {
				put(item, fact)
				return item
			}
		}
		for key, one := range item {
			item[key] = improve(one, found, drop)
		}
	}
	return value
}

func put(song map[string]any, fact facts) {
	song["title"] = fact.Title
	if len(fact.Artists) > 0 {
		ids := map[string]any{} // keep the ids of artists Navidrome knows
		if old, ok := song["artists"].([]any); ok {
			for _, one := range old {
				if entry, ok := one.(map[string]any); ok {
					if name, ok := entry["name"].(string); ok {
						ids[keyOf(name)] = entry["id"]
					}
				}
			}
		}
		list := []any{}
		for _, name := range fact.Artists {
			entry := map[string]any{"name": name, "id": ""}
			if id := ids[keyOf(name)]; id != nil {
				entry["id"] = id
			}
			list = append(list, entry)
		}
		names := strings.Join(fact.Artists, " / ")
		song["artists"], song["artist"], song["displayArtist"] = list, names, names
	}
	old, _ := song["album"].(string)
	if fact.Album != "" {
		song["album"] = fact.Album
	}
	delete(song, "genre")
	song["genres"] = []any{}
	if fact.Style != "" {
		song["genre"] = fact.Style
		song["genres"] = []any{map[string]any{"name": fact.Style}}
	}
	delete(song, "year")
	if fact.Year > 0 {
		song["year"] = fact.Year
	}
	extra := map[string]any{"language": fact.Language, "kind": first(fact.Kind, "歌曲")}
	if fact.Double {
		extra["double"] = true
	}
	if fact.Twin {
		extra["twin"] = true
	}
	if fact.Guess {
		extra["guess"] = true
	}
	if fact.Off {
		extra["off"] = true
	}
	if len(fact.Scenes) > 0 {
		extra["scenes"] = fact.Scenes
	}
	if fact.Online != "" {
		extra["online"] = sourceName(fact.Online)
	}
	if old != fact.Album && unknown.MatchString(old) { // else all songs without an album would share one
		extra["album"] = keyOf(fact.Album + strings.Join(fact.Artists[:min(1, len(fact.Artists))], ""))
	}
	song["qnap"] = extra
	if id, ok := song["id"].(string); ok {
		art, _ := song["coverArt"].(string)
		song["coverArt"] = artOf(id, art, fact, unknown.MatchString(old))
	}
}

// --- the short list of styles in place of Navidrome's genres, for the watch and
// other Subsonic programs

func (s *server) genres(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	found, _ := s.catalog.current()
	if r.Form.Get("f") != "json" || len(found) == 0 || !s.nav.allowed(query) {
		return false
	}
	counts := map[string]int{}
	for _, fact := range found {
		if fact.Kind == "" && !fact.Double && !fact.Off {
			counts[fact.Style]++
		}
	}
	list := []map[string]any{}
	for _, style := range styles {
		if counts[style] > 0 {
			list = append(list, map[string]any{"value": style, "songCount": counts[style], "albumCount": 0})
		}
	}
	answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{
		"status": "ok", "version": apiVersion, "genres": map[string]any{"genre": list}}})
	return true
}

func (s *server) songsByStyle(w http.ResponseWriter, r *http.Request) bool {
	query := credentials(r)
	style := r.Form.Get("genre")
	found, order := s.catalog.current()
	if r.Form.Get("f") != "json" || !slices.Contains(styles, style) || !s.nav.allowed(query) {
		return false
	}
	number := func(key string, fallback int) int {
		if value, err := strconv.Atoi(r.Form.Get(key)); err == nil && value >= 0 {
			return value
		}
		return fallback
	}
	count, offset := min(number("count", 10), 500), number("offset", 0)
	var ids []string
	for _, song := range order {
		if fact := found[song.ID]; fact.Style == style && fact.Kind == "" && !fact.Double && !fact.Off {
			ids = append(ids, song.ID)
		}
	}
	ids = ids[min(offset, len(ids)):]
	ids = ids[:min(count, len(ids))]
	songs := make([]map[string]any, len(ids))
	var wait sync.WaitGroup
	slots := make(chan struct{}, 6)
	for i, id := range ids { // asked for with the listener's account, so only songs they may hear
		wait.Add(1)
		slots <- struct{}{}
		go func() {
			defer func() { <-slots; wait.Done() }()
			one := maps.Clone(query)
			one.Set("id", id)
			var got struct{ Song map[string]any }
			if s.nav.ask("getSong", one, &got) && got.Song != nil {
				put(got.Song, found[id])
				songs[i] = got.Song
			}
		}()
	}
	wait.Wait()
	songs = slices.DeleteFunc(songs, func(song map[string]any) bool { return song == nil })
	answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{
		"status": "ok", "version": apiVersion, "songsByGenre": map[string]any{"song": songs}}})
	return true
}

func (c *catalog) current() (map[string]facts, []rawSong) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.found, c.raw
}

type double struct {
	Title  string `json:"title"`
	Artist string `json:"artist"`
	File   string `json:"file"`
	Size   int64  `json:"size"`
	Rate   int    `json:"rate"`
	Better string `json:"better"`
	Kept   int    `json:"kept"` // its bit rate
}

// doubles lists the worse copies and what is kept instead.
func (c *catalog) doubles() []double {
	facts, songs := c.current()
	byID := map[string]rawSong{}
	for _, song := range songs {
		byID[song.ID] = song
	}
	list := []double{}
	for _, song := range songs {
		if fact := facts[song.ID]; fact.Double {
			better := byID[fact.Better]
			list = append(list, double{fact.Title, strings.Join(fact.Artists, " / "), shown(song), song.Size, song.BitRate, shown(better), better.BitRate})
		}
	}
	return list
}

// shown is the file as the owner knows it, without the ending of a stand-in.
func shown(song rawSong) string { return strings.TrimSuffix(song.full(), standIn) }
