package main

// What changed in the list of songs since a page last read it. The songs are
// put into groups by their id; the page keeps one mark for each group and gets
// only the groups whose mark is another now. The NAS remembers nothing about
// any page, so a restart or a restored backup changes nothing.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	groups      = 2048 // the same number as in web/library.js
	markSize    = 8
	songsAtOnce = 2000 // so an e-reader never gets everything in one piece
	pageOfSongs = 1000
	pagesAtOnce = 4
)

type snapshot struct {
	user  string
	taken time.Time
	songs [groups][]map[string]any
	marks string
}

// snapshots keeps a list between the parts of one answer.
type snapshots struct {
	mu   sync.Mutex
	next int
	kept map[string]*snapshot
}

func groupOf(id string) int {
	sum := fnv.New32a()
	sum.Write([]byte(id))
	return int(sum.Sum32() % groups)
}

func (s *snapshots) keep(one *snapshot) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.kept == nil {
		s.kept = map[string]*snapshot{}
	}
	for key, old := range s.kept {
		if time.Since(old.taken) > 2*time.Minute || len(s.kept) > 8 {
			delete(s.kept, key)
		}
	}
	s.next++
	key := fmt.Sprintf("%d-%d", time.Now().UnixNano(), s.next)
	s.kept[key] = one
	return key
}

func (s *snapshots) get(key, user string) *snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	if one := s.kept[key]; one != nil && one.user == user {
		return one
	}
	return nil
}

func (s *snapshots) drop(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.kept, key)
}

// hiddenFor lists whole-album files whose songs are listed one by one.
func (s *server) hiddenFor(query url.Values) []string {
	_, hidden := s.tracks.summary()
	name, admin := s.nav.isAdmin(query)
	s.nav.mu.Lock()
	_, limited := s.nav.choices.Limits[name]
	s.nav.mu.Unlock()
	if limited && !admin {
		return []string{} // this account cannot hear the parts, so it keeps the whole
	}
	return hidden
}

func (s *server) takeSnapshot(ctx context.Context, query url.Values, folder string) (*snapshot, error) {
	s.catalog.mu.Lock()
	found := s.catalog.found
	s.catalog.mu.Unlock()
	leave := map[string]bool{}
	for _, id := range s.hiddenFor(query) {
		leave[id] = true
	}
	type marked struct {
		id   string
		song map[string]any
		sum  uint64
	}
	read := func(start int) ([]marked, int, error) {
		page := url.Values{"query": {""}, "songCount": {strconv.Itoa(pageOfSongs)}, "songOffset": {strconv.Itoa(start)}, "albumCount": {"0"}, "artistCount": {"0"}}
		for key, value := range query {
			page[key] = value
		}
		if folder != "" {
			page.Set("musicFolderId", folder)
		}
		var got struct {
			Result struct{ Song []map[string]any } `json:"searchResult3"`
		}
		if ctx.Err() != nil || !s.nav.ask("search3", page, &got) {
			return nil, 0, errors.New("读取曲库失败，请稍后再试。")
		}
		list := []marked{}
		for _, song := range got.Result.Song {
			id, _ := song["id"].(string)
			if id == "" || leave[id] || found[id].Off {
				continue
			}
			if fact, ok := found[id]; ok {
				put(song, fact)
			}
			raw, _ := json.Marshal(song) // keys come sorted
			hash := fnv.New64a()
			hash.Write(raw)
			list = append(list, marked{id, song, hash.Sum64()})
		}
		return list, len(got.Result.Song), nil
	}
	one := &snapshot{user: query.Get("u"), taken: time.Now()}
	seen := map[string]bool{} // a scan meanwhile can shift the pages
	var sums [groups]uint64   // of all in a group, so their order does not matter
	for start, more := 0, true; more; start += pagesAtOnce * pageOfSongs {
		var lists [pagesAtOnce][]marked
		var counts [pagesAtOnce]int
		var failed [pagesAtOnce]error
		var wait sync.WaitGroup
		for i := range pagesAtOnce {
			wait.Add(1)
			go func() {
				defer wait.Done()
				lists[i], counts[i], failed[i] = read(start + i*pageOfSongs)
			}()
		}
		wait.Wait()
		for i, list := range lists {
			if failed[i] != nil {
				return nil, failed[i]
			}
			more = more && counts[i] == pageOfSongs
			for _, entry := range list {
				if !seen[entry.id] {
					seen[entry.id] = true
					group := groupOf(entry.id)
					one.songs[group] = append(one.songs[group], entry.song)
					sums[group] += entry.sum
				}
			}
		}
	}
	marks := make([]byte, 0, groups*markSize)
	for _, sum := range sums {
		marks = fmt.Appendf(marks, "%08x", uint32(sum^sum>>32))
	}
	one.marks = string(marks)
	return one, nil
}

// songs answers qnapSongs: marks from last time in, changed groups out. The
// marks that come back are the ones to send next; "left" songs are still to come.
func (s *server) songs(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	failed := func(code int, text string) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": code, "message": text}})
	}
	query := credentials(r)
	if !s.nav.allowed(query) {
		failed(40, "Wrong username or password")
		return
	}
	token := r.Form.Get("token")
	one := s.snapshots.get(token, query.Get("u"))
	if one == nil {
		var err error
		if one, err = s.takeSnapshot(r.Context(), query, r.Form.Get("musicFolderId")); err != nil {
			failed(0, err.Error())
			return
		}
		token = ""
	}
	known := []byte(r.Form.Get("marks"))
	if len(known) != len(one.marks) {
		known = slices.Repeat([]byte("-"), len(one.marks))
	}
	changed, songs, left := []int{}, []map[string]any{}, 0
	for group, list := range one.songs {
		at := group * markSize
		if string(known[at:at+markSize]) == one.marks[at:at+markSize] {
			continue
		}
		if len(songs) >= songsAtOnce {
			left += len(list) + 1 // an emptied group has to be told too
			continue
		}
		copy(known[at:], one.marks[at:at+markSize])
		changed = append(changed, group)
		songs = append(songs, list...)
	}
	if left > 0 && token == "" {
		token = s.snapshots.keep(one)
	} else if left == 0 && token != "" {
		s.snapshots.drop(token)
	}
	body, _ := json.Marshal(map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion, "qnapSongs": map[string]any{
		"marks": string(known), "groups": changed, "songs": songs, "left": left, "token": token,
	}}})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	send(w, http.StatusOK, body, strings.Contains(r.Header.Get("Accept-Encoding"), "gzip"))
}
