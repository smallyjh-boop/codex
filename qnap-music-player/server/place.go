package main

// Where each device of an account is in its music, so that another one can go
// on from there. A device tells this when a song starts, stops or is wound,
// and once in a while; in between the place is reckoned from the clock.

import (
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	placeSongs   = 200 // of a queue, around the song that plays
	placeDevices = 20
	placeDays    = 7
)

type place struct {
	Device   string    `json:"device"`
	Name     string    `json:"name"`
	Songs    []string  `json:"songs"`
	Index    int       `json:"index"`
	Position float64   `json:"position"`
	Playing  bool      `json:"playing"`
	Every    float64   `json:"every"` // the device tells again within so many seconds
	At       time.Time `json:"at"`
}

type places struct {
	mu     sync.Mutex
	file   string
	loaded bool
	stored time.Time
	users  map[string][]place
}

func (p *places) load() {
	if p.loaded {
		return
	}
	p.loaded, p.users = true, map[string][]place{}
	if raw, err := os.ReadFile(p.file); err == nil {
		if err := json.Unmarshal(raw, &p.users); err != nil || p.users == nil {
			p.users = map[string][]place{}
		}
	}
}

// tell keeps what a device says. Without songs it is about the queue told before.
func (p *places) tell(user string, now place) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.load()
	list := slices.Clone(p.users[user])
	at := slices.IndexFunc(list, func(one place) bool { return one.Device == now.Device })
	if len(now.Songs) == 0 {
		if at < 0 {
			return
		}
		now.Songs = list[at].Songs
	}
	if now.Index < 0 || now.Index >= len(now.Songs) {
		return
	}
	if at >= 0 {
		list = slices.Delete(list, at, at+1)
	}
	list = append([]place{now}, list...) // the newest first
	p.users[user] = list[:min(len(list), placeDevices)]
	// A place lost with a power cut is no great loss; the disk may rest meanwhile.
	if now.Playing && time.Since(p.stored) < 5*time.Minute {
		return
	}
	p.stored = time.Now()
	raw, _ := json.Marshal(p.users)
	os.MkdirAll(filepath.Dir(p.file), 0o755)
	err := os.WriteFile(p.file+".new", raw, 0o600)
	if err == nil {
		err = os.Rename(p.file+".new", p.file)
	}
	if err != nil {
		log.Print("记住听到哪里：", err)
	}
}

// other is the place of the device used last, unless that is the one asking.
func (p *places) other(user, device string) (place, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.load()
	list := p.users[user]
	if len(list) == 0 || list[0].Device == device || time.Since(list[0].At) > placeDays*24*time.Hour {
		return place{}, false
	}
	return list[0], true
}

// songsOf looks up songs by id, in their order; nil for those that are gone.
func (s *server) songsOf(query url.Values, ids []string) []map[string]any {
	s.catalog.mu.Lock()
	found := s.catalog.found
	s.catalog.mu.Unlock()
	songs := make([]map[string]any, len(ids))
	var wait sync.WaitGroup
	turn := make(chan struct{}, 8)
	for i, id := range ids {
		if found[id].Off {
			continue
		}
		wait.Add(1)
		turn <- struct{}{}
		go func() {
			defer func() { <-turn; wait.Done() }()
			ask := url.Values{"id": {id}}
			for key, value := range query {
				ask[key] = value
			}
			var got struct{ Song map[string]any }
			if s.nav.ask("getSong", ask, &got) && got.Song != nil {
				if fact, ok := found[id]; ok {
					put(got.Song, fact)
				}
				songs[i] = got.Song
			}
		}()
	}
	wait.Wait()
	return songs
}

func (s *server) place(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	query := credentials(r)
	if !s.nav.allowed(query) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 40, "message": "Wrong username or password"}})
		return
	}
	user, device := strings.ToLower(query.Get("u")), r.Form.Get("device")
	if device == "" || len(device) > 64 {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 10, "message": "device is missing"}})
		return
	}
	number := func(key string) float64 {
		value, err := strconv.ParseFloat(r.Form.Get(key), 64)
		if err != nil || !(value >= 0 && value < 1e7) {
			return 0
		}
		return value
	}
	if r.Form.Has("index") {
		now := place{Device: device, Name: short(strings.TrimSpace(r.Form.Get("name")), 40), Index: int(number("index")), Position: number("position"),
			Playing: r.Form.Get("playing") == "true", Every: min(number("every"), 600), At: time.Now()}
		if ids := r.Form.Get("songs"); ids != "" {
			now.Songs = strings.Split(ids, ",")
			now.Songs = now.Songs[:min(len(now.Songs), placeSongs)]
		}
		s.places.tell(user, now)
		reply(map[string]any{"status": "ok", "version": apiVersion, "qnapPlace": map[string]any{}})
		return
	}
	result := map[string]any{}
	if last, ok := s.places.other(user, device); ok {
		ids := url.Values{"id": slices.Clone(last.Songs)}
		s.copies.known(ids) // files renamed since
		all := r.Form.Get("songs") == "all"
		wanted := ids["id"]
		if !all {
			wanted = wanted[last.Index : last.Index+1]
		}
		songs := s.songsOf(query, wanted)
		current := songs[0]
		if all {
			current = songs[last.Index]
		}
		if current != nil { // else that song is gone
			ago := time.Since(last.At).Seconds()
			position := last.Position
			if last.Playing {
				position += min(ago, last.Every+15)
			}
			length, _ := current["duration"].(float64)
			if length > 0 {
				position = min(position, max(0, length-3))
			}
			other := map[string]any{"device": last.Device, "name": last.Name, "song": current, "index": last.Index, "ids": ids["id"],
				"position": position, "playing": last.Playing && ago < last.Every+15, "ago": int(ago), "at": last.At.Unix()}
			if all {
				index, list := 0, []map[string]any{}
				for i, song := range songs {
					if i == last.Index {
						index = len(list)
					}
					if song != nil {
						list = append(list, song)
					}
				}
				other["index"], other["songs"] = index, list
				delete(other, "ids")
			}
			if length == 0 || last.Index+1 < len(last.Songs) || position < length-10 { // else it was heard to the end
				result["other"] = other
			}
		}
	}
	reply(map[string]any{"status": "ok", "version": apiVersion, "qnapPlace": result})
}
