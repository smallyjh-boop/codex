package main

// What an account played through and what it skipped, from all its devices
// together, so that every device suggests from the same knowledge. A device
// sends what is new there and gets what the others sent since it last asked.

import (
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
)

const (
	heardKept    = 3000 // events of an account
	heardAtOnce  = 1500 // as many as a device keeps itself
	heardBatches = 40
)

// heardEvent is [song, hour of the day, 1 when skipped early], with its number.
type heardEvent struct {
	Song    string `json:"i"`
	Hour    int    `json:"h"`
	Skipped int    `json:"s,omitempty"`
	Number  int    `json:"n"`
}

type heardList struct {
	Last    int          `json:"last"`
	Events  []heardEvent `json:"events"`
	Batches []string     `json:"batches"` // that arrived; a lost answer makes a device send again
}

type heard struct {
	mu     sync.Mutex
	file   string
	loaded bool
	users  map[string]*heardList
}

func (h *heard) tell(user, batch string, events []heardEvent, since int) (int, []heardEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.loaded {
		h.loaded = true
		if raw, err := os.ReadFile(h.file); err == nil {
			json.Unmarshal(raw, &h.users)
		}
		if h.users == nil {
			h.users = map[string]*heardList{}
		}
	}
	list := h.users[user]
	if list == nil {
		list = &heardList{}
		h.users[user] = list
	}
	if len(events) > 0 && (batch == "" || !slices.Contains(list.Batches, batch)) {
		for _, one := range events {
			list.Last++
			one.Number = list.Last
			list.Events = append(list.Events, one)
		}
		list.Events = slices.Clone(list.Events[max(0, len(list.Events)-heardKept):])
		if batch != "" {
			list.Batches = append(list.Batches, batch)
			list.Batches = slices.Clone(list.Batches[max(0, len(list.Batches)-heardBatches):])
		}
		if err := writeFile(h.file, h.users); err != nil {
			log.Print("记住听过和跳过的歌：", err)
		}
	}
	if since > list.Last { // of a NAS that was set up anew
		since = 0
	}
	news := []heardEvent{}
	for _, one := range list.Events {
		if one.Number > since {
			news = append(news, one)
		}
	}
	return list.Last, news
}

// heardOf takes events=[[song, hour, skipped], …] and answers with those after since.
func (s *server) heardOf(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 512<<10)
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	query := credentials(r)
	if !s.nav.allowed(query) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 40, "message": "Wrong username or password"}})
		return
	}
	var sent [][3]any
	if text := r.Form.Get("events"); text != "" && json.Unmarshal([]byte(text), &sent) != nil {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 10, "message": "events cannot be read"}})
		return
	}
	events := []heardEvent{}
	for _, one := range sent[max(0, len(sent)-heardAtOnce):] {
		id, _ := one[0].(string)
		hour, _ := one[1].(float64)
		skipped, _ := one[2].(float64)
		if id == "" || len(id) > 64 || !(hour >= 0 && hour < 24) {
			continue
		}
		event := heardEvent{Song: id, Hour: int(hour)}
		if skipped != 0 {
			event.Skipped = 1
		}
		events = append(events, event)
	}
	since, _ := strconv.Atoi(r.Form.Get("since"))
	last, news := s.heard.tell(strings.ToLower(query.Get("u")), short(r.Form.Get("batch"), 40), events, since)
	ids := url.Values{}
	for _, one := range news {
		ids.Add("id", one.Song)
	}
	s.copies.known(ids) // files renamed since
	list := make([][3]any, len(news))
	for i, one := range news {
		list[i] = [3]any{ids["id"][i], one.Hour, one.Skipped}
	}
	reply(map[string]any{"status": "ok", "version": apiVersion, "qnapHeard": map[string]any{"last": last, "since": since, "events": list}})
}
