package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The places on the internet that know about songs. Only the title and the
// artist (and for lyrics the length) are sent. Each can be switched off in the
// settings. QQ and NetEase have no official interface; when one refuses or
// slows us down it gets a rest, and the others go on.

type candidate struct {
	Source   string
	Ref      string // the song's id there, for the lyrics
	Title    string
	Artists  []string
	Album    string
	Year     int
	Style    string
	Language string
	Cover    string // address with {size}
	Seconds  float64
}

type website struct {
	Key, Name string
	Official  bool
	gap       time.Duration // between two questions
	search    func(ctx context.Context, w *sources, title, artist string) ([]candidate, error)
	lyrics    func(ctx context.Context, w *sources, ref string) (string, error)
}

var errBusy = errors.New("限流")
var errResting = errors.New("在休息")

var sourceList = []*website{
	{Key: "qq", Name: "QQ 音乐", gap: 3 * time.Second, search: searchQQ, lyrics: lyricsQQ},
	{Key: "netease", Name: "网易云音乐", gap: 1500 * time.Millisecond, search: searchNetease, lyrics: lyricsNetease},
	{Key: "itunes", Name: "iTunes", Official: true, gap: 3500 * time.Millisecond, search: searchITunes},
	{Key: "lrclib", Name: "LRCLIB（歌词）", Official: true, gap: 500 * time.Millisecond},
}

type sources struct {
	client  *http.Client
	enabled func(key string) bool
	gaps    bool // off in tests

	mu     sync.Mutex
	next   map[string]time.Time // when the next question may be asked
	fails  map[string]int
	resume map[string]time.Time
}

var safeHosts = regexp.MustCompile(`^(u\.y\.qq\.com|c\.y\.qq\.com|y\.gtimg\.cn|y\.qq\.com|music\.163\.com|p\d+\.music\.126\.net|itunes\.apple\.com|[a-z0-9-]+\.mzstatic\.com|lrclib\.net)$`)

func newSources(enabled func(string) bool) *sources {
	return &sources{enabled: enabled, gaps: true, next: map[string]time.Time{}, fails: map[string]int{}, resume: map[string]time.Time{},
		client: &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) > 3 || !safeHosts.MatchString(r.URL.Hostname()) {
				return errors.New("转到了别的网站")
			}
			return nil
		}}}
}

func (w *sources) ready(key string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.enabled(key) && time.Now().After(w.resume[key])
}

// gone: refused several times in a row, so nobody should wait for it.
func (w *sources) gone(key string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.fails[key] >= 3
}

// use asks one source when its turn comes, and lets it rest after failures.
func (w *sources) use(ctx context.Context, key string, action func() error) error {
	if !w.ready(key) {
		return errResting
	}
	var gap time.Duration
	for _, one := range sourceList {
		if one.Key == key {
			gap = one.gap
		}
	}
	if w.gaps {
		w.mu.Lock()
		at := w.next[key]
		if now := time.Now(); at.Before(now) {
			at = now
		}
		w.next[key] = at.Add(gap)
		w.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Until(at)):
		}
	}
	err := action()
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case err == nil:
		w.fails[key] = 0
	case ctx.Err() != nil:
	case errors.Is(err, errBusy):
		w.fails[key]++
		w.resume[key] = time.Now().Add(time.Duration(min(60, 10*w.fails[key])) * time.Minute)
	default:
		if w.fails[key]++; w.fails[key] >= 4 {
			w.resume[key] = time.Now().Add(time.Duration(min(120, 5*w.fails[key])) * time.Minute)
		}
	}
	return err
}

func (w *sources) resting() map[string]string {
	w.mu.Lock()
	defer w.mu.Unlock()
	list := map[string]string{}
	for key, until := range w.resume {
		if time.Now().Before(until) {
			list[key] = until.UTC().Format(time.RFC3339)
		}
	}
	return list
}

func (w *sources) get(ctx context.Context, address, referer string, body string) ([]byte, error) {
	parsed, err := url.Parse(address)
	if err != nil || !safeHosts.MatchString(parsed.Hostname()) {
		return nil, errors.New("地址不对")
	}
	method, content := "GET", io.Reader(nil)
	if body != "" {
		method, content = "POST", strings.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, address, content)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", "Mozilla/5.0 (compatible; QnapMusic)")
	if referer != "" {
		request.Header.Set("Referer", referer)
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := w.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusOK:
	case http.StatusForbidden, http.StatusTooManyRequests, http.StatusServiceUnavailable:
		return nil, errBusy
	case http.StatusNotFound:
		return nil, nil
	default:
		return nil, fmt.Errorf("HTTP %d", response.StatusCode)
	}
	return io.ReadAll(io.LimitReader(response.Body, 8<<20))
}

func (w *sources) json(ctx context.Context, address, referer, body string, into any) error {
	raw, err := w.get(ctx, address, referer, body)
	if err != nil {
		return err
	}
	if raw == nil {
		return errors.New("没有这个地址")
	}
	return json.Unmarshal(raw, into)
}

func yearOf(text string) int {
	if len(text) < 4 {
		return 0
	}
	year, _ := strconv.Atoi(text[:4])
	if year < 1900 || year > time.Now().Year()+1 {
		return 0
	}
	return year
}

// --- QQ

var (
	qqStyles = map[int]string{1: "流行", 2: "古典轻音乐", 3: "爵士蓝调", 15: "爵士蓝调", 20: "电子舞曲", 23: "民谣", 34: "说唱", 36: "摇滚"}
	// 0 also stands for "not filled in", so it is only used where nothing else is known.
	qqLanguages = map[int]string{1: "粤语", 3: "日语", 4: "韩语", 5: "英语", 9: "纯音乐"}
)

func searchQQ(ctx context.Context, w *sources, title, artist string) ([]candidate, error) {
	question, _ := json.Marshal(map[string]any{
		"comm": map[string]any{"ct": 19, "cv": 1859, "uin": "0"},
		"req": map[string]any{"method": "DoSearchForQQMusicDesktop", "module": "music.search.SearchCgiService",
			"param": map[string]any{"num_per_page": 10, "page_num": 1, "query": strings.TrimSpace(title + " " + artist), "search_type": 0}}})
	var answer struct {
		Req struct {
			Code int
			Data struct {
				Body struct {
					Song struct {
						List []struct {
							Mid, Name       string
							Interval        float64
							Genre, Language int
							TimePublic      string `json:"time_public"`
							Album           struct{ Mid, Name string }
							Singer          []struct{ Name string }
						}
					}
				}
			}
		}
	}
	if err := w.json(ctx, "https://u.y.qq.com/cgi-bin/musicu.fcg", "https://y.qq.com/", string(question), &answer); err != nil {
		return nil, err
	}
	if answer.Req.Code != 0 { // 2001: too many questions
		return nil, errBusy
	}
	var list []candidate
	for _, song := range answer.Req.Data.Body.Song.List {
		one := candidate{Source: "qq", Ref: song.Mid, Title: song.Name, Album: song.Album.Name, Year: yearOf(song.TimePublic),
			Style: qqStyles[song.Genre], Language: qqLanguages[song.Language], Seconds: song.Interval}
		if song.Album.Mid != "" {
			one.Cover = "https://y.gtimg.cn/music/photo_new/T002R{size}x{size}M000" + song.Album.Mid + ".jpg"
		}
		for _, singer := range song.Singer {
			one.Artists = append(one.Artists, singer.Name)
		}
		list = append(list, one)
	}
	return list, nil
}

func lyricsQQ(ctx context.Context, w *sources, ref string) (string, error) {
	var answer struct{ Lyric string }
	err := w.json(ctx, "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&nobase64=1&songmid="+url.QueryEscape(ref), "https://y.qq.com/", "", &answer)
	return answer.Lyric, err
}

// --- NetEase

func searchNetease(ctx context.Context, w *sources, title, artist string) ([]candidate, error) {
	var answer struct {
		Code   int
		Result struct {
			Songs []struct {
				ID          int64
				Name        string
				Dt          float64
				PublishTime int64
				Al          struct{ Name, PicURL string }
				Ar          []struct{ Name string }
			}
		}
	}
	address := "https://music.163.com/api/cloudsearch/pc?type=1&limit=10&s=" + url.QueryEscape(strings.TrimSpace(title+" "+artist))
	if err := w.json(ctx, address, "https://music.163.com/", "", &answer); err != nil {
		return nil, err
	}
	if answer.Code != 200 {
		return nil, errBusy
	}
	var list []candidate
	for _, song := range answer.Result.Songs {
		one := candidate{Source: "netease", Ref: strconv.FormatInt(song.ID, 10), Title: song.Name, Album: song.Al.Name, Seconds: song.Dt / 1000}
		if song.PublishTime > 0 {
			one.Year = yearOf(time.UnixMilli(song.PublishTime).UTC().Add(8 * time.Hour).Format("2006"))
		}
		if song.Al.PicURL != "" {
			one.Cover = strings.Replace(song.Al.PicURL, "http://", "https://", 1) + "?param={size}y{size}"
		}
		for _, singer := range song.Ar {
			one.Artists = append(one.Artists, singer.Name)
		}
		list = append(list, one)
	}
	return list, nil
}

func lyricsNetease(ctx context.Context, w *sources, ref string) (string, error) {
	var answer struct {
		Code int
		Lrc  struct{ Lyric string }
	}
	if err := w.json(ctx, "https://music.163.com/api/song/lyric?lv=1&tv=-1&id="+url.QueryEscape(ref), "https://music.163.com/", "", &answer); err != nil {
		return "", err
	}
	if answer.Code != 200 {
		return "", errBusy
	}
	return answer.Lrc.Lyric, nil
}

// --- iTunes

func searchITunes(ctx context.Context, w *sources, title, artist string) ([]candidate, error) {
	country := "US"
	if hasHan(title + artist) {
		country = "TW"
	}
	var answer struct {
		Results []struct {
			TrackName, ArtistName, CollectionName, ReleaseDate, PrimaryGenreName, ArtworkUrl100 string
			TrackTimeMillis                                                                     float64
		}
	}
	address := "https://itunes.apple.com/search?media=music&entity=song&limit=8&country=" + country + "&term=" + url.QueryEscape(strings.TrimSpace(title+" "+artist))
	if err := w.json(ctx, address, "", "", &answer); err != nil {
		return nil, err
	}
	var list []candidate
	for _, song := range answer.Results {
		one := candidate{Source: "itunes", Title: song.TrackName, Artists: persons(song.ArtistName), Album: song.CollectionName, Year: yearOf(song.ReleaseDate),
			Style: match(genreRules, song.PrimaryGenreName), Seconds: song.TrackTimeMillis / 1000,
			Cover: strings.Replace(song.ArtworkUrl100, "100x100", "{size}x{size}", 1)}
		if regexp.MustCompile(`(?i)canto|粵語|粤语`).MatchString(song.PrimaryGenreName) {
			one.Language = "粤语"
		}
		list = append(list, one)
	}
	return list, nil
}

// --- LRCLIB has only lyrics

func (w *sources) lrclib(ctx context.Context, title, artist string, seconds float64) (string, error) {
	var list []struct {
		TrackName, ArtistName, SyncedLyrics, PlainLyrics string
		Duration                                         float64
	}
	address := "https://lrclib.net/api/search?track_name=" + url.QueryEscape(title) + "&artist_name=" + url.QueryEscape(artist)
	if err := w.json(ctx, address, "", "", &list); err != nil {
		return "", err
	}
	plain := ""
	for _, one := range list {
		if gap := one.Duration - seconds; !sameTitle(one.TrackName, title) || gap > 4 || gap < -4 {
			continue
		}
		if one.SyncedLyrics != "" {
			return one.SyncedLyrics, nil
		}
		if plain == "" {
			plain = one.PlainLyrics
		}
	}
	return plain, nil
}

// --- comparing

func plainTitle(text string) string {
	if short := strings.TrimSpace(extras.ReplaceAllString(text, "")); keyOf(short) != "" {
		return short
	}
	return text
}

// closeTo lets traditional and simplified spellings pass: as long, and half the letters.
func closeTo(a, b string) bool {
	x, y := []rune(a), []rune(b)
	if len(x) != len(y) || len(x) < 3 || !hasHan(a) {
		return false
	}
	equal := 0
	for i := range x {
		if x[i] == y[i] {
			equal++
		}
	}
	return equal*2 >= len(x)
}

func sameTitle(a, b string) bool {
	x, y := keyOf(plainTitle(a)), keyOf(plainTitle(b))
	return x != "" && (x == y || closeTo(x, y))
}

func sameArtist(mine, theirs []string) bool {
	for _, a := range mine {
		for _, b := range theirs {
			x, y := keyOf(a), keyOf(b)
			if x == "" || y == "" {
				continue
			}
			if one, ok := singers[x]; ok {
				x = keyOf(one.name)
			}
			if one, ok := singers[y]; ok {
				y = keyOf(one.name)
			}
			if x == y || closeTo(x, y) || len([]rune(x)) >= 2 && len([]rune(y)) >= 2 && hasHan(x+y) && (strings.Contains(x, y) || strings.Contains(y, x)) {
				return true
			}
		}
	}
	return false
}

func sourceName(key string) string {
	if at := slices.IndexFunc(sourceList, func(one *website) bool { return one.Key == key }); at >= 0 {
		return sourceList[at].Name
	}
	return key
}
