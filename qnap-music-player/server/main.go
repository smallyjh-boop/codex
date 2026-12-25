// The server of QNAP Music, one program for everything: it serves the player,
// runs Navidrome (library, playlists, conversion) behind it, creates the first
// account, adds the configured music folders, makes CUE albums and rare formats
// playable, and tidies the information about the songs.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

type server struct {
	nav       *navidrome
	tracks    *tracks
	catalog   *catalog
	copies    *copies
	online    *online
	ai        *ai
	updates   *updater
	identity  *identity
	snapshots snapshots
	places    places
	loudness  loudness
	failed    failures
	mixed     mixdown
	heard     heard
	casts     casts
	artwork   artwork
	web       http.Handler
	stop      func()
	ctx       context.Context
}

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

// webFolder is where the player's files are. A downloaded version brings its own;
// WEB_DIR may still name the old ones, if it was set for the container.
func webFolder() string {
	if os.Getenv("QNAP_STARTED") != "" {
		if program, err := os.Executable(); err == nil {
			own := filepath.Join(filepath.Dir(program), "web")
			if _, err := os.Stat(filepath.Join(own, "index.html")); err == nil {
				return own
			}
		}
	}
	return env("WEB_DIR", "/web")
}

func main() {
	log.SetFlags(log.LstdFlags)
	data := env("DATA_DIR", "/data")
	folders := configuredFolders()
	watchLogs()
	updates := newUpdater(data)
	updates.takeOver()
	restoreIfAsked(data)
	nav, err := startNavidrome(data, folders)
	if err != nil {
		log.Fatal(err)
	}
	web, err := loadWeb(webFolder())
	if err != nil {
		log.Fatal(err)
	}
	s := &server{nav: nav, web: web, identity: &identity{file: filepath.Join(data, "qnap", "who.key")}, tracks: newTracks(data, nav), catalog: newCatalog(data, nav),
		places:   places{file: filepath.Join(data, "qnap", "places.json")},
		loudness: loudness{file: filepath.Join(data, "qnap", "loud.json"), measure: measureLoudness},
		heard:    heard{file: filepath.Join(data, "qnap", "heard.json")},
		casts:    casts{file: filepath.Join(data, "qnap", "cast.json")},
		failed:   failures{file: filepath.Join(data, "qnap", "failed.json"), wake: make(chan struct{}, 1)}}
	s.online = newOnline(data, nav, s.catalog)
	s.ai = newAI(data, s.catalog, s.online)
	s.updates = updates
	s.catalog.more = func() learned {
		more := learned{online: s.online.snapshot()}
		more.aiArtists, more.aiSongs, more.aiNames = s.ai.answers()
		more.same = s.ai.sames()
		return more
	}
	s.copies = newCopies(data, nav, s.catalog, s.tracks)
	s.copies.judged, s.ai.unclear = s.ai.named, s.copies.unclear
	s.copies.moved = func(ids map[string]string) error {
		s.online.moved(ids)
		return s.ai.moved(ids)
	}
	s.copies.changed = func() { s.catalog.expect(true); nav.poke() }
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	s.stop, updates.stop = stop, stop
	s.ctx = ctx
	go s.ai.more(ctx)
	go updates.follow(ctx, func() bool {
		nav.mu.Lock()
		defer nav.mu.Unlock()
		return !nav.choices.UpdateManual
	})
	go s.keepUp(ctx)
	go s.copies.finish(ctx)
	go s.copies.followNames(ctx, updates.quiet)
	go s.copies.follow(ctx, updates.quiet)
	go s.followFailed(ctx, updates.quiet)
	go daily(ctx, data, func() bool { return nav.adminName() != "" })

	listener := &http.Server{Addr: ":" + env("PORT", "8080"), Handler: s.routes(), ReadHeaderTimeout: 20 * time.Second}
	go func() {
		if err := listener.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("QNAP Music 已启动，音乐目录 %d 个", len(folders))
	select {
	case <-ctx.Done():
		listener.Close()
		nav.stop()
	case <-nav.gone:
		log.Fatal("Navidrome 退出了") // the container restarts both
	}
}

// keepUp adds the folders once there is an account, and looks for CUE albums and
// rare formats every hour and whenever the library is updated by hand.
func (s *server) keepUp(ctx context.Context) {
	for ctx.Err() == nil { // until Navidrome answers
		if _, err := s.nav.firstTime(); err == nil {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	looking := false
	for {
		s.nav.mu.Lock()
		wait := time.Duration(s.nav.choices.ScanHours) * time.Hour
		s.nav.mu.Unlock()
		timed := wait > 0
		if !timed {
			wait = 24 * time.Hour
		}
		if err := s.nav.addFolders(); err != nil {
			wait, timed = 10*time.Second, false
			if !errors.Is(err, errNoAdmin) {
				log.Print("音乐目录：", err)
			}
		} else {
			if err := s.tracks.update(ctx); err != nil && ctx.Err() == nil {
				log.Print("整轨与特殊格式：", err)
			}
			if err := s.catalog.update(ctx); err != nil && ctx.Err() == nil {
				log.Print("曲库整理：", err)
				wait, timed = time.Minute, false
			} else if !looking {
				looking = true
				go s.online.run(ctx)
			} else {
				s.online.poke()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-s.nav.wake:
		case <-time.After(wait):
			if timed {
				if err := s.nav.scan(); err != nil {
					log.Print("定时扫描：", err)
				}
			}
		}
	}
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/server/health", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("/server/setup", s.setup)
	mux.HandleFunc("/rest/", s.rest)
	mux.HandleFunc("/cast/", s.castFile)
	mux.Handle("/", s.web)
	return mux
}

func answer(w http.ResponseWriter, code int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(value)
}

// setup says whether there is an account yet, and creates the first one.
func (s *server) setup(w http.ResponseWriter, r *http.Request) {
	first, err := s.nav.firstTime()
	if err != nil {
		answer(w, http.StatusBadGateway, map[string]string{"error": "服务还在启动，请稍等。"})
		return
	}
	if r.Method != http.MethodPost {
		answer(w, http.StatusOK, map[string]bool{"first": first})
		return
	}
	var account struct{ Username, Password string }
	// The content type keeps other websites from sending this from a browser.
	if r.Header.Get("Content-Type") != "application/json" ||
		json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&account) != nil ||
		strings.TrimSpace(account.Username) == "" || len(account.Password) < 6 {
		answer(w, http.StatusBadRequest, map[string]string{"error": "请填用户名，密码至少 6 位。"})
		return
	}
	if !first {
		answer(w, http.StatusForbidden, map[string]string{"error": "账号已经建过了，请直接登录。"})
		return
	}
	if err := s.nav.createAdmin(account.Username, account.Password); err != nil {
		answer(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	answer(w, http.StatusOK, map[string]bool{"first": false})
}

// rest passes the Subsonic API on, except for what this program does itself.
func (s *server) rest(w http.ResponseWriter, r *http.Request) {
	method := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/rest/"), ".view")
	if query := r.URL.Query(); s.copies.known(query) { // a queue or a phone from before the files were renamed
		r.URL.RawQuery = query.Encode()
	}
	switch method {
	case "qnapMoved":
		s.moved(w, r)
		return
	case "qnapStatus":
		s.status(w, r)
		return
	case "qnapWho":
		s.who(w, r)
		return
	case "qnapApp":
		s.app(w, r)
		return
	case "qnapPick":
		s.pick(w, r)
		return
	case "qnapMix":
		s.mix(w, r)
		return
	case "qnapWish":
		s.wish(w, r)
		return
	case "getLyricsBySongId":
		if s.lyrics(w, r) {
			return
		}
	case "getCoverArt":
		s.cover(w, r)
		return
	case "qnapSongs":
		s.songs(w, r)
		return
	case "qnapLoudness":
		s.loudnessOf(w, r)
		return
	case "qnapFailed":
		s.reportFailed(w, r)
		return
	case "qnapHeard":
		s.heardOf(w, r)
		return
	case "qnapCast":
		s.cast(w, r)
		return
	case "qnapPlace":
		s.place(w, r)
		return
	case "qnapAdmin":
		s.admin(w, r)
		return
	case "qnapEdit":
		s.edit(w, r)
		return
	case "stream", "download":
		s.updates.lastPlay.Store(time.Now().Unix())
		s.instead(r)
		if s.stream(w, r) {
			return
		}
	case "getGenres":
		if s.genres(w, r) {
			return
		}
	case "getSongsByGenre":
		if s.songsByStyle(w, r) {
			return
		}
	case "startScan":
		s.catalog.expect(true)
		defer s.nav.poke()
	}
	if strings.Contains(songMethods, " "+method+" ") {
		s.catalog.serve(w, r, s.nav.proxy)
		return
	}
	s.nav.proxy.ServeHTTP(w, r)
}

func (s *server) status(w http.ResponseWriter, r *http.Request) {
	reply := func(value map[string]any) { answer(w, http.StatusOK, map[string]any{"subsonic-response": value}) }
	query := credentials(r)
	if !s.nav.allowed(query) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 40, "message": "Wrong username or password"}})
		return
	}
	s.nav.learnAdmin(query)
	found, _ := s.tracks.summary()
	name, admin := s.nav.isAdmin(query)
	s.nav.mu.Lock()
	mixes := !slices.Contains(s.nav.choices.NoMixes, name)
	s.nav.mu.Unlock()
	// Phone and PC programs from before 0.6 want a list of folders.
	reply(map[string]any{"status": "ok", "version": apiVersion, "qnapStatus": map[string]any{
		"admin":   admin,
		"folders": []string{}, "tracks": found, "hidden": s.hiddenFor(query), "tidy": s.catalog.summary(), "ai": s.ai.ready(), "picks": s.ai.picks(), "mixes": mixes, "newer": s.updates.appVersion(),
	}})
}

func configuredFolders() []folder {
	var list []folder
	for _, n := range []string{"", "2", "3", "4", "5", "6", "7", "8"} {
		host := os.Getenv("FOLDER" + n)
		if host == "" {
			continue
		}
		list = append(list, folder{Name: filepath.Base(host), Host: host, Path: env("MUSIC_ROOT", "") + "/music" + n, Fixed: true})
	}
	return list
}
