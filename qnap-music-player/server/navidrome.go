package main

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	apiVersion  = "1.16.1"
	tracksName  = "整轨与特殊格式"
	defaultName = "Music Library" // what Navidrome calls the first folder
)

//go:embed mime_types.yaml
var mimeTypes []byte

var errNoAdmin = errors.New("还没有管理员账号")

type navidrome struct {
	base    string
	header  string // name of the header that logs in without a password; new at every start
	data    string
	fixed   []folder // from the .env file
	proxy   *httputil.ReverseProxy
	client  *http.Client
	command *exec.Cmd
	gone    chan struct{}
	wake    chan struct{}

	mu      sync.Mutex
	admin   string
	choices choices
	adding  sync.Mutex
	known   map[string]time.Time // credentials checked a moment ago
}

func startNavidrome(data string, folders []folder) (*navidrome, error) {
	random := make([]byte, 16)
	rand.Read(random)
	port := env("NAVIDROME_PORT", "4533")
	n := &navidrome{
		base: "http://127.0.0.1:" + port, header: "X-Qnap-" + hex.EncodeToString(random), data: data, fixed: folders,
		client: &http.Client{Timeout: 60 * time.Second}, gone: make(chan struct{}), wake: make(chan struct{}, 1),
		known: map[string]time.Time{},
	}
	target, _ := url.Parse(n.base)
	n.proxy = &httputil.ReverseProxy{
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.SetXForwarded()
			r.Out.Host = r.In.Host
			r.Out.Header.Del(n.header)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadGateway) },
	}
	for _, dir := range []string{"resources", "qnap", "tracks"} {
		if err := os.MkdirAll(filepath.Join(data, dir), 0o755); err != nil {
			return nil, fmt.Errorf("数据目录不能写，请检查 PUID/PGID：%w", err)
		}
	}
	if err := os.WriteFile(filepath.Join(data, "resources", "mime_types.yaml"), mimeTypes, 0o644); err != nil {
		return nil, err
	}
	n.choices = choices{ScanHours: 1}
	if raw, err := os.ReadFile(n.settingsFile()); err == nil {
		if err := json.Unmarshal(raw, &n.choices); err != nil {
			log.Print("设置读不了，先用默认的：", err)
			os.Rename(n.settingsFile(), n.settingsFile()+".broken")
			n.choices = choices{ScanHours: 1}
		}
	}
	name, _ := os.ReadFile(filepath.Join(data, "qnap", "admin"))
	n.admin = string(name)

	main := "/music"
	if len(folders) > 0 {
		main = folders[0].Path
	}
	n.command = exec.Command(env("NAVIDROME", "/app/navidrome"))
	errors := func(line string) bool {
		return strings.Contains(line, "level=error") || strings.Contains(line, "level=fatal")
	}
	n.command.Stdout, n.command.Stderr = &watcher{to: os.Stdout, keep: errors}, &watcher{to: os.Stderr, keep: errors}
	n.command.Env = append(os.Environ(),
		"ND_ADDRESS=127.0.0.1", "ND_PORT="+port, "ND_DATAFOLDER="+data, "ND_MUSICFOLDER="+main,
		"ND_EXTAUTH_TRUSTEDSOURCES=127.0.0.1/32", "ND_EXTAUTH_USERHEADER="+n.header,
		// Its shortcut for pages past 50,000 songs fails when sorting by id.
		"ND_DEVOFFSETOPTIMIZE=1000000000",
		"ND_SCANSCHEDULE=0", // keepUp asks, as set in the settings
	)
	if err := n.command.Start(); err != nil {
		return nil, err
	}
	go func() {
		n.command.Wait()
		close(n.gone)
	}()
	return n, nil
}

func (n *navidrome) stop() {
	n.command.Process.Signal(syscall.SIGTERM)
	select {
	case <-n.gone:
	case <-time.After(8 * time.Second):
		n.command.Process.Kill()
	}
}

func (n *navidrome) poke() {
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

func (n *navidrome) adminName() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.admin
}

func (n *navidrome) setAdmin(name string) {
	n.mu.Lock()
	n.admin = name
	n.mu.Unlock()
	os.WriteFile(filepath.Join(n.data, "qnap", "admin"), []byte(name), 0o600)
	n.poke()
}

// call uses Navidrome's own API as the administrator.
func (n *navidrome) call(method, path string, body, into any) error {
	admin := n.adminName()
	if admin == "" {
		return errNoAdmin
	}
	var content io.Reader
	if body != nil {
		encoded, _ := json.Marshal(body)
		content = bytes.NewReader(encoded)
	}
	request, err := http.NewRequest(method, n.base+path, content)
	if err != nil {
		return err
	}
	request.Header.Set(n.header, admin)
	request.Header.Set("Content-Type", "application/json")
	response, err := n.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(response.Body, 300))
		return fmt.Errorf("%s: HTTP %d %s", path, response.StatusCode, text)
	}
	if into == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(into)
}

type library struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Path  string `json:"path"`
	Songs int    `json:"totalSongs"`
}

// addFolders makes Navidrome's libraries match the configuration. Folders that
// are no longer configured are left alone, so their play counts are kept.
func (n *navidrome) addFolders() error {
	n.adding.Lock()
	defer n.adding.Unlock()
	var libraries []library
	if err := n.call("GET", "/api/library", nil, &libraries); err != nil {
		return err
	}
	have := map[string]library{}
	for _, item := range libraries {
		have[item.Path] = item
	}
	wanted := append(n.folderList(), folder{Name: tracksName, Path: filepath.Join(n.data, "tracks")})
	taken := map[string]bool{}
	added := false
	for _, item := range wanted {
		name := item.Name
		for i := 2; taken[name]; i++ {
			name = fmt.Sprintf("%s %d", item.Name, i)
		}
		taken[name] = true
		old, exists := have[item.Path]
		if exists && old.Name != defaultName {
			continue
		}
		value := map[string]any{"name": name, "path": item.Path, "defaultNewUsers": true}
		method, path := "POST", "/api/library"
		if exists {
			method, path = "PUT", fmt.Sprintf("/api/library/%d", old.ID)
			value["id"] = old.ID
		}
		if err := n.call(method, path, value, nil); err != nil {
			return err
		}
		added = added || !exists
	}
	if added {
		if err := n.shareFolders(); err != nil {
			return err
		}
		return n.scan()
	}
	return nil
}

func (n *navidrome) scan() error {
	return n.call("GET", "/rest/startScan?f=json&c=qnap&v="+apiVersion+"&u="+url.QueryEscape(n.adminName()), nil, nil)
}

// scanned waits until Navidrome has finished looking at the files.
func (n *navidrome) scanned(ctx context.Context) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
		var body struct {
			Response struct {
				ScanStatus struct{ Scanning bool }
			} `json:"subsonic-response"`
		}
		if err := n.call("GET", "/rest/getScanStatus?f=json&c=qnap&v="+apiVersion+"&u="+url.QueryEscape(n.adminName()), nil, &body); err != nil {
			return err
		}
		if !body.Response.ScanStatus.Scanning {
			return nil
		}
	}
}

func (n *navidrome) firstTime() (bool, error) {
	response, err := n.client.Get(n.base + "/app/")
	if err != nil {
		return false, err
	}
	defer response.Body.Close()
	page, err := io.ReadAll(response.Body)
	if err != nil {
		return false, err
	}
	text := strings.ReplaceAll(string(page), `\`, "")
	if !strings.Contains(text, `"firstTime":`) {
		return false, errors.New("unexpected page")
	}
	return strings.Contains(text, `"firstTime":true`), nil
}

func (n *navidrome) createAdmin(name, password string) error {
	body, _ := json.Marshal(map[string]string{"username": name, "password": password})
	response, err := n.client.Post(n.base+"/auth/createAdmin", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("没有建成账号（HTTP %d）", response.StatusCode)
	}
	n.setAdmin(name)
	return nil
}

// credentials keeps only the part of a request that says who is asking.
func credentials(r *http.Request) url.Values {
	r.ParseForm()
	query := url.Values{"f": {"json"}, "v": {apiVersion}, "c": {"qnap"}}
	for _, key := range []string{"u", "p", "t", "s", "apiKey"} {
		if value := r.Form.Get(key); value != "" {
			query.Set(key, value)
		}
	}
	return query
}

func (n *navidrome) ask(method string, query url.Values, into any) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	request, _ := http.NewRequestWithContext(ctx, "GET", n.base+"/rest/"+method+"?"+query.Encode(), nil)
	response, err := n.client.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	var body struct {
		Response json.RawMessage `json:"subsonic-response"`
	}
	var status struct{ Status string }
	if json.NewDecoder(response.Body).Decode(&body) != nil || json.Unmarshal(body.Response, &status) != nil || status.Status != "ok" {
		return false
	}
	return into == nil || json.Unmarshal(body.Response, into) == nil
}

func (n *navidrome) allowed(query url.Values) bool {
	key := query.Encode()
	n.mu.Lock()
	until, ok := n.known[key]
	n.mu.Unlock()
	if ok && time.Now().Before(until) {
		return true
	}
	if !n.ask("ping", query, nil) {
		return false
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.known) > 200 {
		clear(n.known)
	}
	n.known[key] = time.Now().Add(5 * time.Minute)
	return true
}

// learnAdmin covers a library that already had its account before this program.
func (n *navidrome) learnAdmin(query url.Values) {
	if n.adminName() != "" {
		return
	}
	if name, admin := n.isAdmin(query); admin {
		n.setAdmin(name)
	}
}

func (n *navidrome) forget() {
	n.mu.Lock()
	clear(n.known)
	n.mu.Unlock()
}

func token(password, salt string) string {
	sum := md5.Sum([]byte(password + salt)) // what the Subsonic API asks for
	return hex.EncodeToString(sum[:])
}
