package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeWeb func(r *http.Request) (int, string)

func (f fakeWeb) RoundTrip(r *http.Request) (*http.Response, error) {
	code, body := f(r)
	return &http.Response{StatusCode: code, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
}

func setUp(t *testing.T, web fakeWeb, songs []rawSong) (*online, *ai) {
	t.Helper()
	data := t.TempDir()
	os.MkdirAll(filepath.Join(data, "qnap"), 0o755)
	nav := &navidrome{data: data}
	c := newCatalog(data, nav)
	o := newOnline(data, nav, c)
	o.sources.gaps = false
	o.sources.client.Transport = web
	a := newAI(data, c, o)
	c.more = func() learned {
		more := learned{online: o.snapshot()}
		more.aiArtists, more.aiSongs, more.aiNames = a.answers()
		more.same = a.sames()
		return more
	}
	c.raw = songs
	if err := c.again(); err != nil {
		t.Fatal(err)
	}
	return o, a
}

func cand(title, artist, album string, seconds float64) candidate {
	return candidate{Source: "qq", Ref: "r", Title: title, Artists: []string{artist}, Album: album, Seconds: seconds, Year: 2003}
}

func TestJudge(t *testing.T) {
	q := question{title: "晴天", artists: []string{"周杰伦"}, seconds: 269}
	for name, c := range map[string]struct {
		q    question
		list []candidate
		want string
	}{
		"same":                 {q, []candidate{cand("晴天", "翻唱的人", "x", 269), cand("晴天", "周杰伦", "叶惠美", 270)}, "sure 叶惠美"},
		"album before best-of": {q, []candidate{cand("晴天", "周杰倫", "周杰伦精选", 269), cand("晴天", "周杰伦", "叶惠美", 270)}, "sure 叶惠美"},
		"live":                 {q, []candidate{cand("晴天 (Live)", "周杰伦", "演唱会", 269)}, "near 演唱会"},
		"longer":               {q, []candidate{cand("晴天", "周杰伦", "叶惠美", 300)}, "near 叶惠美"},
		"another singer":       {q, []candidate{cand("晴天", "某人", "x", 269)}, "none "},
		"traditional":          {question{title: "光辉岁月", artists: []string{"Beyond"}, seconds: 300}, []candidate{cand("光輝歲月", "BEYOND", "命運派對", 299)}, "sure 命運派對"},
		"wrong way round":      {question{title: "某个新人", artists: []string{"没人知道的歌"}, seconds: 200}, []candidate{cand("没人知道的歌", "某个新人", "a", 201)}, "sure a"},
		"open name":            {question{title: "晚风-陈婧霏", parts: []string{"晚风", "陈婧霏"}, seconds: 200}, []candidate{cand("晚风", "陈婧霏", "b", 204)}, "sure b"},
		"title only":           {question{title: "晚风", seconds: 200}, []candidate{cand("晚风", "陈婧霏", "b", 201)}, "ask b"},
	} {
		got := judge(c.q, c.list)
		if text := got.State + " " + got.Album; text != c.want {
			t.Errorf("%s: %s, want %s", name, text, c.want)
		}
	}
}

const qqSong = `{"req":{"code":0,"data":{"body":{"song":{"list":[{"mid":"m1","name":"晚风","interval":200,"genre":23,"language":1,"time_public":"2020-01-02","album":{"mid":"a1","name":"夜"},"singer":[{"name":"陈婧霏"}]}]}}}}}`

func TestOnlineFillsGaps(t *testing.T) {
	songs := untagged("晚风-陈婧霏")
	o, _ := setUp(t, func(r *http.Request) (int, string) {
		if r.URL.Host == "u.y.qq.com" {
			return 200, qqSong
		}
		return 200, `{"code":200,"result":{},"results":[]}`
	}, songs)
	o.pass(context.Background())
	got := o.catalog.found[songs[0].ID]
	if got.Title != "晚风" || strings.Join(got.Artists, "") != "陈婧霏" || got.Album != "夜" || got.Year != 2020 || got.Style != "民谣" || got.Language != "粤语" || !got.Cover || got.Online != "qq" {
		t.Errorf("%+v", got)
	}
	if err := o.decide([]string{songs[0].ID}, false); err != nil {
		t.Fatal(err)
	}
	if got = o.catalog.found[songs[0].ID]; got.Album != "" || got.Online != "" {
		t.Errorf("still there after a no: %+v", got)
	}
	if len(o.waiting()) != 0 {
		t.Error("asked again after a no")
	}
}

// Only the title is known: rules first, then the model, then the owner.
func TestWhoseSong(t *testing.T) {
	cand := func(source, artist, album string, seconds float64) candidate {
		return candidate{Source: source, Title: "不是说好不分手", Artists: []string{artist}, Album: album, Seconds: seconds}
	}
	q := question{title: "不是说好不分手", seconds: 200, around: "华语/不是说好不分手.mp3"}
	for name, c := range map[string]struct {
		q    question
		list []candidate
		want string
	}{
		"nobody but a collection": {q, []candidate{cand("qq", "群星", "x", 200)}, "none "},
		"collection and singer":   {q, []candidate{cand("qq", "群星", "x", 200), cand("qq", "甲人", "y", 200)}, "sure 甲人"},
		"two sources agree":       {q, []candidate{cand("qq", "甲人", "x", 202), cand("qq", "乙人", "y", 200), cand("netease", "甲人", "x", 202)}, "sure 甲人"},
		"two singers":             {q, []candidate{cand("qq", "甲人", "x", 200), cand("netease", "乙人", "y", 200)}, "ask 甲人"},
		"folder says it": {question{title: q.title, seconds: 200, around: "乙人/不是说好不分手.mp3"},
			[]candidate{cand("qq", "甲人", "x", 200), cand("netease", "甲人", "x", 200), cand("qq", "乙人", "y", 200)}, "sure 乙人"},
	} {
		got := settle(c.q, c.list)
		if text := got.State + " " + strings.Join(got.Artists, ""); text != c.want {
			t.Errorf("%s: %s, want %s", name, text, c.want)
		}
	}
	if telling("晚风") || !telling("不是说好不分手") || !telling("Hotel California") {
		t.Error("telling")
	}

	answer := `{"items":[{"n":1,"pick":2}]}`
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": answer}}}})
	}))
	defer service.Close()
	for _, picked := range []bool{true, false} {
		songs := untagged("不是说好不分手")
		o, a := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
		id := songs[0].ID
		o.set(id, settle(q, []candidate{cand("qq", "甲人", "x", 200), cand("netease", "乙人", "y", 200)}))
		if _, total := o.review(0, 20); total != 1 {
			t.Error("without a model the owner decides", total)
		}
		a.order(context.Background(), "ai-set", map[string][]string{"url": {service.URL}, "model": {"m"}, "limit": {"100"}})
		a.state.Auto = true
		if _, total := o.review(0, 20); total != 0 {
			t.Error("the owner is asked before the model")
		}
		if !picked {
			answer = `{"items":[{"n":1,"pick":0}]}`
		}
		if err := a.run(context.Background(), false); err != nil {
			t.Fatal(err)
		}
		_, total := o.review(0, 20)
		if artist := strings.Join(o.catalog.found[id].Artists, ""); picked && (artist != "乙人" || total != 0) || !picked && (artist != "" || total != 1) {
			t.Error(picked, artist, total)
		}
	}
	// What was put aside by an earlier version is looked at again.
	songs := untagged("晚风")
	o, _ := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
	old := found{State: isOpen}
	old.Key = ask(songs[0], o.catalog.found[songs[0].ID]).key()
	o.set(songs[0].ID, old)
	if len(o.waiting()) != 1 {
		t.Error("not asked again")
	}
}

func TestBusySourceIsNotAnAnswer(t *testing.T) {
	asked := 0
	o, _ := setUp(t, func(r *http.Request) (int, string) {
		if r.URL.Host == "u.y.qq.com" {
			asked++
			return 200, `{"req":{"code":2001}}`
		}
		return 200, `{"code":200,"result":{},"results":[]}`
	}, untagged("美错-周深", "体面-于文文"))
	if later := o.pass(context.Background()); !later {
		t.Error("should come back later")
	}
	if len(o.list) != 0 || asked != 1 || o.sources.ready("qq") {
		t.Errorf("%v, asked %d times", o.list, asked)
	}
}

func TestLyrics(t *testing.T) {
	got := parseLyrics("[ti:x]\n[00:10.50][01:00.00]副歌\r\n[00:05]第<00:06.00>一句\n")
	text, _ := json.Marshal(got.Line)
	if !got.Synced || string(text) != `[{"start":5000,"value":"第一句"},{"start":10500,"value":"副歌"},{"start":60000,"value":"副歌"}]` {
		t.Errorf("%s", text)
	}
	if got = parseLyrics("一\n二"); got.Synced || len(got.Line) != 2 {
		t.Errorf("%+v", got)
	}
}

func TestAI(t *testing.T) {
	asked := 0
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Authorization") != "Bearer k" {
			w.WriteHeader(401)
			return
		}
		if strings.Contains(string(body), "response_format") {
			w.WriteHeader(400)
			return
		}
		asked++
		content := `好的：{"items":[{"n":1,"style":"民谣","language":"华语","scenes":["安静","火星"]},{"n":2,"style":"不存在的","artist":"乙队"},{"n":99,"style":"摇滚"}]}`
		if strings.Contains(string(body), "没有歌手信息") {
			content = `{"items":[{"n":1,"style":"不存在的","artist":"乙队"}]}`
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": content}}}, "usage": map[string]any{"total_tokens": 700}})
	}))
	defer service.Close()
	songs := untagged("歌一", "歌二", "丙丁-乙队")
	songs[0].Artist, songs[1].Artist = "无名甲", "无名甲"
	_, a := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
	a.state.Retry = new(int) // see TestAITellsCopies
	form := map[string][]string{"url": {service.URL}, "key": {"k"}, "model": {"m"}, "limit": {"1"}}
	if err := a.order(context.Background(), "ai-set", form); err != nil {
		t.Fatal(err)
	}
	a.state.Names = map[string]string{keyOf("无名甲"): "", keyOf("乙队"): ""} // see TestAINames
	if n := len(a.waiting()); n != 2 {
		t.Fatalf("%d to ask, want one artist and one song", n)
	}
	if err := a.run(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if err := a.run(context.Background(), false); err != nil { // 1400 tokens now
		t.Fatal(err)
	}
	facts := a.catalog.found
	if one := facts["歌二"]; one.Style != "民谣" || strings.Join(one.Scenes, "") != "开车安静" {
		t.Errorf("%+v", one)
	}
	if one := facts["丙丁-乙队"]; one.Title != "丙丁" || strings.Join(one.Artists, "") != "乙队" || one.Style != "" {
		t.Errorf("%+v", one)
	}
	if len(a.waiting()) != 1 { // the artist just learned is a new question
		t.Errorf("%+v", a.waiting())
	}
	if err := a.sort(context.Background(), []aiItem{{Name: "x"}}); err == nil || !strings.Contains(err.Error(), "上限") {
		t.Error("over the limit:", err)
	}
	form["url"], form["key"] = []string{"https://other.example"}, nil
	a.order(context.Background(), "ai-set", form)
	if a.state.Key != "" {
		t.Error("the key went to another address")
	}
	if raw, _ := json.Marshal(a.summary()); strings.Contains(string(raw), `"k"`) {
		t.Error("the key is shown")
	}
}

// The service is down, says so in several ways, and comes back.
func TestAIGoesOn(t *testing.T) {
	pauses, rests := aiPauses, aiRests
	aiPauses, aiRests = []time.Duration{0, 0, 0}, []time.Duration{time.Millisecond}
	defer func() { aiPauses, aiRests = pauses, rests }()
	calls := 0
	var answers []func(w http.ResponseWriter)
	fail := func(code int) func(w http.ResponseWriter) { return func(w http.ResponseWriter) { w.WriteHeader(code) } }
	say := func(content string) func(w http.ResponseWriter) {
		return func(w http.ResponseWriter) {
			json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": content}}}})
		}
	}
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answers[min(calls, len(answers)-1)](w)
		calls++
	}))
	defer service.Close()
	try := func(list ...func(w http.ResponseWriter)) *ai {
		songs := untagged("歌一", "歌二")
		songs[0].Artist, songs[1].Artist = "无名甲", "无名乙"
		_, a := setUp(t, func(*http.Request) (int, string) { return 500, "" }, songs)
		a.order(context.Background(), "ai-set", map[string][]string{"url": {service.URL}, "model": {"m"}, "limit": {"100"}})
		calls, answers = 0, list
		return a
	}
	good := say(`{"items":[{"n":1,"style":"民谣"},{"n":2,"style":"摇滚"}]}`)
	if a := try(fail(503), fail(429), func(w http.ResponseWriter) { w.Write([]byte("<html>")) }, good); a.run(context.Background(), false) != nil || calls != 4 {
		t.Error("gave up after", calls)
	}
	if a := try(fail(401), good); a.run(context.Background(), false) == nil || calls != 1 {
		t.Error("asked again with a wrong key", calls)
	}
	finish := func(a *ai) {
		t.Helper()
		if err := a.run(context.Background(), true); err != nil {
			t.Fatal(err)
		}
		for range 500 {
			time.Sleep(10 * time.Millisecond)
			a.mu.Lock()
			busy := a.busy
			a.mu.Unlock()
			if !busy {
				return
			}
		}
		t.Fatal("still busy")
	}
	down := fail(500)
	a := try(down, down, down, down, down, down, down, down, down, good)
	if finish(a); len(a.waiting()) != 0 || a.problem != "" {
		t.Error("did not go on by itself", calls, a.problem)
	}
	// An answer that never makes sense must not hold up the rest.
	a = try(say("不知道"), say("不知道"), good)
	if finish(a); len(a.waiting()) != 0 || a.problem != "" {
		t.Error(calls, a.problem)
	}
	// Stopping ends the rest at once.
	aiRests = []time.Duration{time.Hour}
	a = try(down)
	go func() { time.Sleep(200 * time.Millisecond); a.order(context.Background(), "ai-stop", nil) }()
	if finish(a); a.problem != "" {
		t.Error(a.problem)
	}
}

func bundle(files map[string]string) []byte {
	var raw bytes.Buffer
	archive := zip.NewWriter(&raw)
	for name, text := range files {
		one, _ := archive.Create(name)
		one.Write([]byte(text))
	}
	archive.Close()
	return raw.Bytes()
}

func TestUpdate(t *testing.T) {
	good := bundle(map[string]string{"qnap-music": "program", "web/index.html": "page"})
	sum := sha256.Sum256(good)
	served := good
	u := newUpdater(t.TempDir())
	u.client.Transport = fakeWeb(func(r *http.Request) (int, string) {
		switch {
		case strings.Contains(r.URL.Path, "/releases/download/qnap-music-v99.10.0/SHA256SUMS"):
			return 200, fmt.Sprintf("%s  qnap-music-server-amd64.zip\n%s  qnap-music-server-arm64.zip\n", hex.EncodeToString(sum[:]), hex.EncodeToString(sum[:]))
		case strings.HasSuffix(r.URL.Path, ".zip"):
			return 200, string(served)
		}
		return 200, `[{"tag_name":"v999.0.0"},{"tag_name":"qnap-music-v99.9.0"},{"tag_name":"qnap-music-v99.10.0"},{"tag_name":"qnap-music-v100.0.0","draft":true}]`
	})
	if err := u.check(context.Background()); err != nil || u.latest.Version != "99.10.0" {
		t.Fatal(err, u.latest)
	}
	served = append([]byte("x"), good...)
	if err := u.install(context.Background()); err == nil || !strings.Contains(err.Error(), "不完整") {
		t.Error("damaged file used:", err)
	}
	if u.state().Version != "" {
		t.Error("damaged version chosen")
	}
	if unpack(bundle(map[string]string{"../evil": "x", "qnap-music": "p"}), filepath.Join(u.dir, "9.9.9")) == nil {
		t.Error("wrote outside its folder")
	}
	os.MkdirAll(u.dir, 0o755)
	writeFile(u.stateFile(), running{Version: "99.10.0", Tries: 2}) // did not come up twice
	u.takeOver()
	if state := u.state(); state.Version != "" || state.Bad != "99.10.0" {
		t.Errorf("%+v", state)
	}
	if !newer("0.10.0", "0.9.9") || newer("0.9.0", "0.9.0") || newer("0.9.0", "1.0.0") {
		t.Error("newer")
	}
}

// The program of the PC comes as it is, its small upgrades with a signature.
func TestPcApp(t *testing.T) {
	small := []byte("small")
	sum := sha256.Sum256(small)
	u := newUpdater(t.TempDir())
	u.client.Transport = fakeWeb(func(r *http.Request) (int, string) { return 200, "small" })
	u.latest = release{Version: "9.9.9", Files: map[string]string{installers["pc-update"]: hex.EncodeToString(sum[:]), installers["pc"]: strings.Repeat("0", 64)}}
	path, number, err := u.installer(context.Background(), installers["pc-update"])
	if err != nil || number != "9.9.9" {
		t.Fatal(err, number)
	}
	news := u.pcNews(path, number)
	decode := func(name string) []byte { raw, _ := base64.StdEncoding.DecodeString(news[name].(string)); return raw }
	key, err := x509.ParsePKIXPublicKey(decode("key"))
	if err != nil || !ecdsa.VerifyASN1(key.(*ecdsa.PublicKey), sum[:], decode("sign")) {
		t.Error("signature", err)
	}
	if path, _, err := u.installer(context.Background(), installers["pc"]); err == nil || path != "" {
		t.Error("damaged program given out")
	}
}

// LIVE=1 go test -run Live: asks the real sources about a few well-known songs.
func TestLive(t *testing.T) {
	if os.Getenv("LIVE") == "" {
		t.Skip()
	}
	songs := []rawSong{}
	for name, seconds := range map[string]float64{"晴天-周杰伦": 269, "千千阙歌-陈慧娴": 298, "成都-赵雷": 328, "体面-于文文": 282, "Karma Police": 264} {
		songs = append(songs, rawSong{ID: fmt.Sprint("s", len(songs)), Title: name, Path: name + ".mp3", Duration: seconds, LibraryPath: "/music"})
	}
	o, _ := setUp(t, nil, songs)
	o.sources.client.Transport = nil
	o.sources.gaps = true
	ctx, cancel := context.WithTimeout(context.Background(), 70*time.Second)
	defer cancel()
	o.pass(ctx)
	for _, song := range songs {
		one := o.list[song.ID]
		fact := o.catalog.found[song.ID]
		words := parseLyrics(o.words(ctx, song.ID))
		picture, err := o.picture(ctx, strings.ReplaceAll(one.Cover, "{size}", "300"))
		t.Logf("%s: %s %s | %s %v 《%s》 %d %s %s %v | %d lines synced %v | %s %v", song.ID, one.State, one.Source, fact.Title, fact.Artists, fact.Album, fact.Year, fact.Language, fact.Style, fact.Scenes, len(words.Line), words.Synced, filepath.Base(picture), err)
	}
	t.Log(o.sources.resting())
}

// APK=unsigned.apk SIGNED=out.apk go test -run Signing, then apksigner verify.
func TestSigning(t *testing.T) {
	file := filepath.Join(t.TempDir(), "key.pem")
	one, err := loadKey(file)
	if err != nil {
		t.Fatal(err)
	}
	again, err := loadKey(file)
	if err != nil || !bytes.Equal(one.cert, again.cert) || !one.key.Equal(again.key) {
		t.Fatal("another key the second time", err)
	}
	raw := bundle(map[string]string{"AndroidManifest.xml": strings.Repeat("x", 3<<20)})
	made, err := again.sign(raw)
	if err != nil {
		t.Fatal(err)
	}
	if archive, err := zip.NewReader(bytes.NewReader(made), int64(len(made))); err != nil || len(archive.File) != 1 {
		t.Error("the file does not open any more", err)
	}
	if _, err := again.sign(made); err == nil {
		t.Error("signed twice")
	}
	if name := os.Getenv("APK"); name != "" {
		raw, _ := os.ReadFile(name)
		made, err := again.sign(raw)
		if err != nil {
			t.Fatal(err)
		}
		os.WriteFile(os.Getenv("SIGNED"), made, 0o644)
	}
}
