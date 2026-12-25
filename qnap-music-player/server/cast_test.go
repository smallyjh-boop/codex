package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// television is a device of the house: it fetches what it is told to play.
type television struct {
	mu       sync.Mutex
	state    string
	address  string
	title    string
	position float64
	volume   int
	played   []string // address and kind of each song that began
	noFlac   bool
	*httptest.Server
}

func newTelevision() *television {
	tv := &television{state: "NO_MEDIA_PRESENT", volume: 20}
	tv.Server = httptest.NewServer(tv)
	return tv
}

func (tv *television) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/about.xml" {
		service := func(kind, path string) string {
			return "<service><serviceType>urn:schemas-upnp-org:service:" + kind + ":1</serviceType><controlURL>" + path + "</controlURL></service>"
		}
		io.WriteString(w, `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><friendlyName>客厅电视</friendlyName><UDN>uuid:tv</UDN><serviceList>`+
			service("RenderingControl", "/volume")+service("ConnectionManager", "/manager")+service("AVTransport", "/play")+`</serviceList></device></root>`)
		return
	}
	raw, _ := io.ReadAll(r.Body)
	field := func(name string) string {
		got := regexp.MustCompile("(?s)<" + name + ">(.*?)</" + name + ">").FindStringSubmatch(string(raw))
		if got == nil {
			return ""
		}
		return strings.NewReplacer("&lt;", "<", "&gt;", ">", "&#34;", `"`, "&amp;", "&").Replace(got[1])
	}
	_, action, _ := strings.Cut(strings.Trim(r.Header.Get("SOAPACTION"), `"`), "#")
	tv.mu.Lock()
	defer tv.mu.Unlock()
	said := ""
	switch action {
	case "GetProtocolInfo":
		said = "<Sink>http-get:*:audio/mpeg:*,http-get:*:audio/flac:*</Sink>"
	case "SetAVTransportURI":
		tv.address, tv.state, tv.position = field("CurrentURI"), "STOPPED", 0
		about := regexp.MustCompile("<dc:title>(.*?)</dc:title>").FindStringSubmatch(field("CurrentURIMetaData"))
		if about != nil {
			tv.title = about[1]
		}
	case "Play":
		if tv.state != "PAUSED_PLAYBACK" {
			answer, err := http.Get(tv.address)
			if err != nil || answer.StatusCode != 200 || tv.noFlac && answer.Header.Get("Content-Type") == "audio/flac" {
				w.WriteHeader(500)
				io.WriteString(w, "<Envelope><errorCode>704</errorCode></Envelope>")
				return
			}
			head := make([]byte, 4)
			io.ReadFull(answer.Body, head)
			answer.Body.Close()
			tv.played = append(tv.played, tv.title+" "+answer.Header.Get("Content-Type")+" "+strconv.FormatBool(string(head) == "fLaC"))
		}
		tv.state = "PLAYING"
	case "Pause":
		tv.state = "PAUSED_PLAYBACK"
	case "Stop":
		tv.state = "STOPPED"
	case "Seek":
		tv.position = fromClock(field("Target"))
	case "GetTransportInfo":
		said = "<CurrentTransportState>" + tv.state + "</CurrentTransportState>"
	case "GetPositionInfo":
		said = "<TrackURI>" + tv.address + "</TrackURI><TrackDuration>0:03:20</TrackDuration><RelTime>" + clock(tv.position) + "</RelTime>"
	case "GetVolume":
		said = "<CurrentVolume>" + strconv.Itoa(tv.volume) + "</CurrentVolume>"
	case "SetVolume":
		tv.volume, _ = strconv.Atoi(field("DesiredVolume"))
	}
	io.WriteString(w, `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:R xmlns:u="x">`+said+`</u:R></s:Body></s:Envelope>`)
}

func (tv *television) set(change func()) {
	tv.mu.Lock()
	defer tv.mu.Unlock()
	change()
}

func TestTelevision(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	castEvery, castLook, castStart, castOwn = 20*time.Millisecond, 300*time.Millisecond, 300*time.Millisecond, true
	root := t.TempDir()
	t.Setenv("TMPDIR", t.TempDir())
	for _, name := range []string{"one.flac", "two.mp3", "three.wav", "four.flac"} {
		if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=440:d=2", filepath.Join(root, name)).CombinedOutput(); err != nil {
			t.Fatal(string(out))
		}
	}
	var heard sync.Map
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query, status := r.URL.Query(), "ok"
		if query.Get("p") != "right" || query.Get("id") == "hidden" {
			status = "failed"
		}
		if strings.HasSuffix(r.URL.Path, "scrobble") {
			heard.Store(query.Get("id")+query.Get("submission"), true)
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": map[string]any{"status": status, "song": map[string]any{"id": query.Get("id")}}})
	}))
	defer fake.Close()
	songs := []rawSong{{ID: "a", Title: "一 & 二", Path: "one.flac"}, {ID: "b", Title: "二", Path: "two.mp3"}, {ID: "c", Title: "三", Path: "three.wav"},
		{ID: "hidden", Title: "别人的", Path: "four.flac"}, {ID: "d", Title: "四", Path: "four.flac"}}
	for i := range songs {
		songs[i].LibraryPath, songs[i].Duration, songs[i].Channels = root, 200, 1
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	s := &server{ctx: ctx, web: http.NotFoundHandler(), nav: &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}}, tracks: &tracks{}, catalog: &catalog{raw: songs}, copies: &copies{}, updates: &updater{},
		casts: casts{file: filepath.Join(root, "cast.json")}, failed: failures{file: filepath.Join(root, "failed.json")}}
	own := httptest.NewServer(s.routes())
	defer own.Close()
	tv := newTelevision()
	defer tv.Close()

	type view struct {
		On       bool
		Index    int
		Playing  bool
		Position float64
		Volume   int
		Problem  string
		Repeat   string
		Ids      []string
		Screens  []struct{ ID, Name string }
	}
	refused := ""
	ask := func(user, password string, pairs ...string) view {
		t.Helper()
		form := url.Values{"u": {user}, "p": {password}}
		for i := 0; i < len(pairs); i += 2 {
			form.Set(pairs[i], pairs[i+1])
		}
		answer, err := http.PostForm(own.URL+"/rest/qnapCast.view", form)
		if err != nil {
			t.Fatal(err)
		}
		defer answer.Body.Close()
		var got struct {
			Response struct {
				Error struct{ Message string }
				Cast  view `json:"qnapCast"`
			} `json:"subsonic-response"`
		}
		json.NewDecoder(answer.Body).Decode(&got)
		refused = got.Response.Error.Message
		return got.Response.Cast
	}
	me := func(pairs ...string) view { t.Helper(); return ask("me", "right", pairs...) }
	until := func(what string, done func() bool) {
		t.Helper()
		for range 300 {
			if done() {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		tv.set(func() { t.Fatal(what, fmt.Sprintf("%+v", me("do", "state")), tv.state, tv.played) })
	}
	playing := func(want string) func() bool {
		return func() bool {
			tv.mu.Lock()
			defer tv.mu.Unlock()
			return tv.state == "PLAYING" && len(tv.played) > 0 && tv.played[len(tv.played)-1] == want
		}
	}

	place := tv.URL + "/about.xml"
	if got := ask("me", "wrong", "do", "find", "found", place); refused == "" || len(got.Screens) > 0 {
		t.Fatal("without a password")
	}
	for _, outside := range []string{"http://8.8.8.8/about.xml", "https://10.0.0.1/", "file:///etc/passwd", "http://example.com/"} {
		if _, err := describe(ctx, outside); err == nil || err.Error() != "not in this house" {
			t.Error("speaks to", outside, err)
		}
	}
	found := me("do", "find", "found", place)
	// There may be real ones where this is tested.
	if !slices.ContainsFunc(found.Screens, func(one struct{ ID, Name string }) bool { return one.Name == "客厅电视" }) {
		t.Fatal(found)
	}
	if again := me("do", "find"); len(again.Screens) < 1 {
		t.Fatal("forgets the device")
	}
	me("do", "start", "screen", "uuid:else", "songs", "a")
	if refused == "" {
		t.Fatal("a device nobody found")
	}
	me("do", "start", "screen", "uuid:tv", "songs", "a,b,c,hidden,d", "index", "0", "position", "50")
	until("begins", playing("一 &amp; 二 audio/flac true"))
	until("winds", func() bool { return me("do", "state").Position >= 50 })
	if got := me("do", "state", "ids", "1"); got.Volume != 20 || len(got.Ids) != 5 {
		t.Error(got)
	}
	if ask("you", "right", "do", "state").On {
		t.Error("somebody else's music")
	}
	tv.mu.Lock()
	address := tv.address
	tv.mu.Unlock()
	if got, _ := http.Get(strings.Replace(address, "/cast/", "/cast/0", 1)); got.StatusCode != http.StatusNotFound {
		t.Error("the secret does not matter")
	}

	tv.set(func() { tv.position = 150 })
	until("counts", func() bool { _, ok := heard.Load("atrue"); return ok })
	me("do", "pause")
	until("pauses", func() bool { tv.mu.Lock(); defer tv.mu.Unlock(); return tv.state == "PAUSED_PLAYBACK" })
	me("do", "play")
	me("do", "volume", "volume", "35")
	me("do", "seek", "position", "196")
	until("seeks", func() bool {
		tv.mu.Lock()
		defer tv.mu.Unlock()
		return tv.position == 196 && tv.volume == 35 && tv.state == "PLAYING"
	})
	until("knows it", func() bool { return me("do", "state").Position >= 196 })

	tv.set(func() { tv.state = "STOPPED" }) // heard to the end
	until("goes on", playing("二 audio/mpeg false"))
	until("sees it", func() bool { got := me("do", "state"); return got.Index == 1 && got.Playing })
	time.Sleep(100 * time.Millisecond)
	tv.set(func() { tv.position = 60 })
	time.Sleep(100 * time.Millisecond)
	tv.set(func() { tv.state = "STOPPED" }) // by its own remote control
	until("stays", func() bool { got := me("do", "state"); return !got.Playing && got.Index == 1 && got.Position >= 60 })
	me("do", "play")
	until("comes back", func() bool { tv.mu.Lock(); defer tv.mu.Unlock(); return tv.state == "PLAYING" && tv.position >= 60 })

	tv.set(func() { tv.noFlac = true })
	me("do", "jump", "index", "2")
	until("takes MP3 then", playing("三 audio/mpeg false"))
	me("do", "jump", "index", "3")
	until("skips what is not there", playing("四 audio/mpeg false"))
	me("do", "queue", "songs", "d,b", "index", "0")
	time.Sleep(100 * time.Millisecond)
	tv.mu.Lock()
	begun := slices.Clone(tv.played)
	tv.mu.Unlock()
	if got := me("do", "state"); got.Index != 0 || begun[len(begun)-1] != "四 audio/mpeg false" || len(begun) != 5 {
		t.Error("a new queue starts the song again:", got, begun)
	}
	me("do", "sleep", "song", "true")
	time.Sleep(100 * time.Millisecond)
	tv.set(func() { tv.position = 199 })
	time.Sleep(100 * time.Millisecond)
	tv.set(func() { tv.state = "STOPPED" })
	until("sleeps", func() bool { got := me("do", "state"); return !got.Playing && got.Index == 1 })

	me("do", "play")
	until("wakes", playing("二 audio/mpeg false"))
	time.Sleep(100 * time.Millisecond)
	tv.set(func() { tv.address = "http://10.0.0.9/film.mp4" })
	until("leaves it to others", func() bool { got := me("do", "state"); return !got.On && strings.Contains(got.Problem, "在放别的") })
	tv.mu.Lock()
	if tv.state != "PLAYING" {
		t.Error("stops the film")
	}
	tv.mu.Unlock()

	me("do", "start", "screen", "uuid:tv", "songs", "b")
	until("starts again", playing("二 audio/mpeg false"))
	me("do", "stop")
	until("stops", func() bool { tv.mu.Lock(); defer tv.mu.Unlock(); return tv.state == "STOPPED" })
	if got, _ := os.ReadFile(filepath.Join(root, "cast.json")); strings.Contains(string(got), "right") {
		t.Error("keeps a password")
	}
}

func TestHeardTogether(t *testing.T) {
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := "ok"
		if r.URL.Query().Get("p") != "right" {
			status = "failed"
		}
		json.NewEncoder(w).Encode(map[string]any{"subsonic-response": map[string]any{"status": status}})
	}))
	defer fake.Close()
	file := filepath.Join(t.TempDir(), "heard.json")
	fresh := func() *server {
		return &server{nav: &navidrome{base: fake.URL, client: fake.Client(), known: map[string]time.Time{}}, copies: &copies{}, heard: heard{file: file}}
	}
	s := fresh()
	ask := func(user, password, query string) (int, string) {
		w := httptest.NewRecorder()
		s.rest(w, httptest.NewRequest("GET", "/rest/qnapHeard?u="+user+"&p="+password+"&"+query, nil))
		var got struct {
			Response struct {
				Heard struct {
					Last   int
					Events json.RawMessage
				} `json:"qnapHeard"`
			} `json:"subsonic-response"`
		}
		json.Unmarshal(w.Body.Bytes(), &got)
		return got.Response.Heard.Last, string(got.Response.Heard.Events)
	}
	send := url.QueryEscape(`[["a",8,1],["b",30,0],["b",9,0]]`)
	if _, got := ask("me", "wrong", "events="+send); got != "" {
		t.Error("without a password", got)
	}
	if last, got := ask("me", "right", "batch=x&events="+send); last != 2 || got != `[["a",8,1],["b",9,0]]` {
		t.Error(last, got)
	}
	if last, got := ask("me", "right", "since=2&batch=x&events="+send); last != 2 || got != `[]` {
		t.Error("counted twice", last, got)
	}
	s = fresh()
	if last, got := ask("ME", "right", "since=1&batch=y&events="+url.QueryEscape(`[["c",1,1]]`)); last != 3 || got != `[["b",9,0],["c",1,1]]` {
		t.Error("another device", last, got)
	}
	if last, got := ask("you", "right", "since=9"); last != 0 || got != `[]` {
		t.Error("somebody else's", last, got)
	}
}
