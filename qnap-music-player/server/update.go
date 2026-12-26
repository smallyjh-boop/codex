package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// updater brings new versions by itself: it looks at the releases of the
// repository, checks the sum, puts the new program under qnap/app and starts it
// in place of the one in the image. A version that does not come up twice is
// given up and the one from the image runs again. Navidrome itself comes with
// the image and is not changed.

const (
	releaseRepo = "smallyjh-boop/qnap-musicplay"
	releaseMark = "qnap-music-v" // the tags of this program in the repository
)

var installers = map[string]string{"android": "qnap-music-android.apk", "watch": "qnap-music-watch.apk",
	"pc": "qnap-music-pc.zip", "pc-update": "qnap-music-pc-update.json.gz"}

type release struct {
	Version string            `json:"version"`
	Notes   string            `json:"notes"`
	Files   map[string]string `json:"files"` // name -> sum
}

type updater struct {
	data, dir string
	api, load string // changed in tests
	client    *http.Client
	stop      func()
	lastPlay  atomic.Int64

	mu      sync.Mutex
	latest  release
	checked time.Time
	problem string
	working sync.Mutex
	apps    sync.Mutex
}

func newUpdater(data string) *updater {
	api, load := "https://api.github.com", "https://github.com"
	mirror := strings.TrimRight(os.Getenv("UPDATE_URL"), "/") // where GitHub is out of reach
	if mirror != "" {
		api, load = mirror, mirror
	}
	return &updater{data: data, dir: filepath.Join(data, "qnap", "app"), api: api, load: load,
		client: &http.Client{Timeout: 10 * time.Minute, CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if mirror != "" && strings.HasPrefix(r.URL.String(), mirror+"/") {
				return nil
			}
			if host := r.URL.Hostname(); len(via) > 5 || r.URL.Scheme != "https" || host != "github.com" && !strings.HasSuffix(host, ".githubusercontent.com") {
				return errors.New("转到了别的网站")
			}
			return nil
		}}}
}

var versionForm = regexp.MustCompile(`^\d{1,4}\.\d{1,4}\.\d{1,4}$`)

// newer compares "0.10.0" with "0.9.2".
func newer(a, b string) bool {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := range min(len(x), len(y)) {
		m, _ := strconv.Atoi(x[i])
		n, _ := strconv.Atoi(y[i])
		if m != n {
			return m > n
		}
	}
	return len(x) > len(y)
}

// --- starting the newest version

type running struct {
	Version string `json:"version"`
	Tries   int    `json:"tries"`
	Before  string `json:"before,omitempty"` // to go back to; empty is the one in the image
	Bad     string `json:"bad,omitempty"`    // did not come up
}

func (u *updater) stateFile() string { return filepath.Join(u.dir, "current.json") }

func (u *updater) state() (state running) {
	if raw, err := os.ReadFile(u.stateFile()); err == nil {
		json.Unmarshal(raw, &state)
	}
	return state
}

// takeOver runs the downloaded version if it is newer; it only returns if this
// program is the one to run.
func (u *updater) takeOver() {
	if os.Getenv("QNAP_STARTED") != "" {
		return // this is the downloaded one
	}
	state := u.state()
	if !versionForm.MatchString(state.Version) || !newer(state.Version, version) {
		return
	}
	if state.Tries >= 2 {
		log.Printf("新版 %s 两次都没有启动成功，用回 %s", state.Version, first(state.Before, version))
		u.giveUp(state)
		return
	}
	state.Tries++
	if err := writeFile(u.stateFile(), state); err != nil {
		log.Print("自动升级：", err)
		return
	}
	home := filepath.Join(u.dir, state.Version)
	program := filepath.Join(home, "qnap-music")
	err := syscall.Exec(program, []string{program}, append(os.Environ(), "QNAP_STARTED="+version, "WEB_DIR="+filepath.Join(home, "web")))
	log.Printf("新版 %s 启动不了：%v", state.Version, err)
	u.giveUp(state)
}

// giveUp goes back to the version that ran before.
func (u *updater) giveUp(state running) {
	if writeFile(u.stateFile(), running{Version: state.Before, Bad: state.Version}) == nil && state.Before != "" {
		u.takeOver()
	}
}

// settled is called when this version has been running well for a while.
func (u *updater) settled() {
	state := u.state()
	if state.Version != version || state.Tries == 0 {
		return
	}
	state.Tries, state.Before = 0, ""
	writeFile(u.stateFile(), state)
	entries, _ := os.ReadDir(u.dir)
	for _, entry := range entries {
		if entry.IsDir() && versionForm.MatchString(entry.Name()) && entry.Name() != version {
			os.RemoveAll(filepath.Join(u.dir, entry.Name()))
		}
	}
}

// --- finding and fetching

func (u *updater) fetch(ctx context.Context, address string, limit int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", "QnapMusic")
	response, err := u.client.Do(request)
	if err != nil {
		return nil, errors.New("连不上 GitHub。")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub 回答 HTTP %d", response.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err == nil && int64(len(raw)) > limit {
		err = errors.New("文件太大。")
	}
	return raw, err
}

func (u *updater) check(ctx context.Context) error {
	raw, err := u.fetch(ctx, u.api+"/repos/"+releaseRepo+"/releases?per_page=30", 8<<20)
	var list []struct {
		TagName    string `json:"tag_name"`
		Body       string
		Draft      bool
		Prerelease bool
		Assets     []struct{ Name string }
	}
	if err == nil {
		err = json.Unmarshal(raw, &list)
	}
	best := release{}
	for _, one := range list {
		number, ours := strings.CutPrefix(one.TagName, releaseMark)
		if !ours || one.Draft || one.Prerelease || !versionForm.MatchString(number) || best.Version != "" && !newer(number, best.Version) {
			continue
		}
		best = release{Version: number, Notes: one.Body, Files: map[string]string{}}
	}
	if err == nil && best.Version != "" {
		var sums []byte
		if sums, err = u.fetch(ctx, u.address(best.Version, "SHA256SUMS"), 1<<20); err == nil {
			for _, line := range strings.Split(string(sums), "\n") {
				if parts := strings.Fields(line); len(parts) == 2 && len(parts[0]) == 64 {
					best.Files[strings.TrimPrefix(parts[1], "*")] = strings.ToLower(parts[0])
				}
			}
		}
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.problem = ""
	if err != nil {
		u.problem = err.Error()
		return err
	}
	u.checked = time.Now()
	u.latest = best
	return nil
}

func (u *updater) address(number, name string) string {
	return u.load + "/" + releaseRepo + "/releases/download/" + releaseMark + number + "/" + url.PathEscape(name)
}

func (u *updater) file(ctx context.Context, one release, name string) ([]byte, error) {
	sum := one.Files[name]
	if sum == "" {
		return nil, errors.New("这一版没有这个安装包。")
	}
	raw, err := u.fetch(ctx, u.address(one.Version, name), 200<<20)
	if err != nil {
		return nil, err
	}
	if got := sha256.Sum256(raw); hex.EncodeToString(got[:]) != sum {
		return nil, errors.New("下载的文件不完整，没有使用。")
	}
	return raw, nil
}

// install fetches the newest version, makes a backup and starts again.
func (u *updater) install(ctx context.Context) error {
	if !u.working.TryLock() {
		return errors.New("正在升级。")
	}
	defer u.working.Unlock()
	u.mu.Lock()
	one := u.latest
	u.mu.Unlock()
	if one.Version == "" || !newer(one.Version, version) {
		return errors.New("已经是最新版。")
	}
	raw, err := u.file(ctx, one, "qnap-music-server-"+runtime.GOARCH+".zip")
	if err != nil {
		return err
	}
	home := filepath.Join(u.dir, one.Version)
	if err := unpack(raw, home); err != nil {
		os.RemoveAll(home)
		return err
	}
	if err := makeBackup(u.data, ""); err != nil {
		return fmt.Errorf("升级前的备份没有做成，所以没有升级：%w", err)
	}
	next := running{Version: one.Version}
	if os.Getenv("QNAP_STARTED") != "" {
		next.Before = version
	}
	if err := writeFile(u.stateFile(), next); err != nil {
		return err
	}
	log.Printf("升级到 %s，重新启动", one.Version)
	time.AfterFunc(time.Second, u.stop)
	return nil
}

func unpack(raw []byte, home string) error {
	archive, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return errors.New("升级包打不开。")
	}
	os.RemoveAll(home)
	var total uint64
	for _, item := range archive.File {
		if total += item.UncompressedSize64; !filepath.IsLocal(item.Name) || total > 500<<20 {
			return errors.New("升级包不对。")
		}
		path := filepath.Join(home, item.Name)
		if item.FileInfo().IsDir() {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if item.Name == "qnap-music" {
			mode = 0o755
		}
		from, err := item.Open()
		if err != nil {
			return err
		}
		to, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err == nil {
			_, err = io.Copy(to, io.LimitReader(from, 300<<20))
			err = errors.Join(err, to.Close())
		}
		from.Close()
		if err != nil {
			return err
		}
	}
	if _, err := os.Stat(filepath.Join(home, "qnap-music")); err != nil {
		return errors.New("升级包不对。")
	}
	return nil
}

// follow looks for new versions and installs them while nobody listens.
func (u *updater) follow(ctx context.Context, wanted func() bool) {
	wait := 2 * time.Minute
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = 5 * time.Minute
		u.settled()
		u.mu.Lock()
		old := time.Since(u.checked) > 15*time.Minute
		u.mu.Unlock()
		if !wanted() {
			continue
		}
		if old && u.check(ctx) != nil {
			continue
		}
		u.mu.Lock()
		next := u.latest.Version
		u.mu.Unlock()
		if next != "" && newer(next, version) && next != u.state().Bad && u.silent(8*time.Minute) {
			if err := u.install(ctx); err != nil {
				log.Print("自动升级：", err)
				u.mu.Lock()
				u.problem = "没有装成：" + err.Error()
				u.mu.Unlock()
			}
		}
	}
}

// quiet says that nobody has started a song for a while.
func (u *updater) quiet() bool { return u.silent(15 * time.Minute) }

func (u *updater) silent(long time.Duration) bool {
	return time.Since(time.Unix(u.lastPlay.Load(), 0)) > long
}

func (u *updater) summary(auto bool) map[string]any {
	bad := u.state().Bad
	u.mu.Lock()
	defer u.mu.Unlock()
	next := ""
	if u.latest.Version != "" && newer(u.latest.Version, version) {
		next = u.latest.Version
	}
	checked := ""
	if !u.checked.IsZero() {
		checked = u.checked.UTC().Format(time.RFC3339)
	}
	return map[string]any{"auto": auto, "next": next, "notes": u.latest.Notes, "checked": checked, "problem": u.problem, "bad": bad, "apps": u.latest.Files[installers["android"]] != "", "pc": u.latest.Files[installers["pc"]] != ""}
}

// --- installers for the phone, the watch and the e-reader

func (u *updater) appVersion() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.latest.Files[installers["android"]] == "" {
		return ""
	}
	return u.latest.Version
}

// installer returns the signed app of the newest version, fetched when first asked for.
func (u *updater) installer(ctx context.Context, name string) (path, number string, err error) {
	u.mu.Lock()
	one := u.latest
	u.mu.Unlock()
	if one.Files[name] == "" {
		return "", "", nil
	}
	path = filepath.Join(u.dir, "installers", one.Version+"-"+name)
	u.apps.Lock()
	defer u.apps.Unlock()
	if _, err := os.Stat(path); err == nil {
		return path, one.Version, nil
	}
	old, _ := filepath.Glob(filepath.Join(filepath.Dir(path), "*-"+name))
	if !strings.HasSuffix(name, ".apk") { // the program of the PC is too large for the memory of a NAS
		if err := u.keepFile(ctx, one, name, path); err != nil {
			return "", "", err
		}
		for _, file := range old {
			os.Remove(file)
		}
		return path, one.Version, nil
	}
	raw, err := u.file(ctx, one, name)
	if err != nil {
		return "", "", err
	}
	key, err := loadKey(filepath.Join(u.data, "qnap", "app-key.pem"))
	if err != nil {
		return "", "", err
	}
	if raw, err = key.sign(raw); err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", "", err
	}
	for _, file := range old {
		os.Remove(file)
	}
	if err := os.WriteFile(path+".new", raw, 0o644); err != nil {
		return "", "", err
	}
	return path, one.Version, os.Rename(path+".new", path)
}

// keepFile fetches a file of a release to path.
func (u *updater) keepFile(ctx context.Context, one release, name, path string) error {
	request, err := http.NewRequestWithContext(ctx, "GET", u.address(one.Version, name), nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "QnapMusic")
	response, err := u.client.Do(request)
	if err != nil {
		return errors.New("连不上 GitHub。")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub 回答 HTTP %d", response.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	to, err := os.Create(path + ".new")
	if err != nil {
		return err
	}
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(to, hash), io.LimitReader(response.Body, 400<<20))
	err = errors.Join(err, to.Close())
	if err == nil && hex.EncodeToString(hash.Sum(nil)) != one.Files[name] {
		err = errors.New("下载的文件不完整，没有使用。")
	}
	if err != nil {
		os.Remove(path + ".new")
		return err
	}
	return os.Rename(path+".new", path)
}

// pcNews tells the app of the PC what it can upgrade to, signed by this NAS.
func (u *updater) pcNews(path, number string) map[string]any {
	news := map[string]any{"version": ""}
	raw, err := os.ReadFile(path)
	if err != nil {
		return news
	}
	key, err := loadKey(filepath.Join(u.data, "qnap", "app-key.pem"))
	if err != nil {
		return news
	}
	hash := sha256.Sum256(raw)
	signature, err := ecdsa.SignASN1(rand.Reader, key.key, hash[:])
	public, err2 := x509.MarshalPKIXPublicKey(&key.key.PublicKey)
	if err != nil || err2 != nil {
		return news
	}
	return map[string]any{"version": number, "key": base64.StdEncoding.EncodeToString(public), "sign": base64.StdEncoding.EncodeToString(signature)}
}

// app answers /rest/qnapApp: without "get" which version there is, else the file.
func (s *server) app(w http.ResponseWriter, r *http.Request) {
	query := credentials(r)
	name := installers[r.Form.Get("kind")]
	if !s.nav.allowed(query) || name == "" {
		http.NotFound(w, r)
		return
	}
	kind := r.Form.Get("kind")
	path, number, err := s.updates.installer(r.Context(), name)
	if err != nil {
		log.Print("安装包：", err)
	}
	if kind == "pc-update" && r.Form.Get("get") == "" {
		news := map[string]any{"version": ""}
		if path != "" {
			news = s.updates.pcNews(path, number)
		}
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion, "qnapApp": news}})
		return
	}
	if r.Form.Get("get") == "" {
		sum := ""
		if raw, err := os.ReadFile(path); err == nil && number != "" {
			hash := sha256.Sum256(raw)
			sum = hex.EncodeToString(hash[:])
		}
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion,
			"qnapApp": map[string]any{"version": number, "sum": sum}}})
		return
	}
	if err != nil || path == "" {
		http.Error(w, "安装包现在下载不了", http.StatusBadGateway)
		return
	}
	if strings.HasSuffix(name, ".apk") {
		w.Header().Set("Content-Type", "application/vnd.android.package-archive")
	}
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	http.ServeFile(w, r, path)
}

func (u *updater) order(ctx context.Context, order string, nav *navidrome) error {
	switch order {
	case "update-check":
		return u.check(ctx)
	case "update-now":
		return u.install(ctx)
	case "update-auto", "update-manual":
		return nav.choose(func(c *choices) error { c.UpdateManual = order == "update-manual"; return nil })
	}
	return errors.New("请求不对。")
}

var updateOrders = []string{"update-check", "update-now", "update-auto", "update-manual"}

func isUpdate(order string) bool { return slices.Contains(updateOrders, order) }
