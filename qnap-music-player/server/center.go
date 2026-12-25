package main

import (
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The settings centre in the player: folders, accounts, backups and the state of
// the server, all through /rest/qnapAdmin because the phone and PC programs reach
// nothing else.

var version = "0.0.0" // set when it is built, from the file VERSION

var started = time.Now()

// problems keeps the last messages of this program and Navidrome's errors.
type problems struct {
	mu   sync.Mutex
	list []string
}

var recent problems

func (p *problems) add(line string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.list = append(p.list, line); len(p.list) > 60 {
		p.list = p.list[1:]
	}
}

func (p *problems) all() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string{}, p.list...)
}

// watcher passes output on and remembers the lines that matter.
type watcher struct {
	to   io.Writer
	keep func(line string) bool
	rest string
}

func (w *watcher) Write(b []byte) (int, error) {
	w.rest += string(b)
	for {
		line, more, ok := strings.Cut(w.rest, "\n")
		if !ok {
			break
		}
		w.rest = more
		if w.keep(line) {
			if letters := []rune(line); len(letters) > 400 {
				line = string(letters[:400])
			}
			recent.add(line)
		}
	}
	if len(w.rest) > 10_000 {
		w.rest = ""
	}
	return w.to.Write(b)
}

func watchLogs() {
	log.SetOutput(&watcher{to: os.Stderr, keep: func(string) bool { return true }})
}

type device struct {
	Name     string `json:"name"`
	Client   string `json:"client"`
	Username string `json:"userName"`
	LastSeen string `json:"lastSeen"`
}

func (s *server) overview(asker string, admin bool) (map[string]any, error) {
	view := map[string]any{"admin": admin}
	devices := []device{}
	if admin {
		var all []device
		if err := s.nav.call("GET", "/api/player?_start=0&_end=60&_sort=last_seen&_order=DESC", nil, &all); err != nil {
			log.Print("设备列表：", err)
		}
		for _, one := range all {
			if one.Client != "qnap" { // this program itself
				devices = append(devices, one)
			}
		}
		var libraries []library
		if err := s.nav.call("GET", "/api/library", nil, &libraries); err != nil {
			return nil, err
		}
		list := []map[string]any{}
		for _, item := range s.nav.folderList() {
			entry := map[string]any{"name": item.Name, "host": item.Host, "path": item.Path, "off": item.Off, "fixed": item.Fixed, "id": 0, "songs": 0}
			for _, known := range libraries {
				if known.Path == item.Path {
					entry["id"], entry["songs"], entry["name"] = known.ID, max(known.Songs, s.catalog.count(item)), known.Name
				}
			}
			list = append(list, entry)
		}
		users, err := s.nav.users()
		if err != nil {
			return nil, err
		}
		s.nav.mu.Lock()
		settings := s.nav.choices
		s.nav.mu.Unlock()
		people := []map[string]any{}
		for _, one := range users {
			entry := map[string]any{"name": one.Username, "admin": one.Admin}
			if ids, limited := settings.Limits[one.Username]; limited && !one.Admin {
				entry["folders"] = ids
			}
			people = append(people, entry)
		}
		free, total := freeSpace(s.nav.data)
		view["folders"], view["users"], view["backups"] = list, people, backups(s.nav.data)
		view["online"], view["ai"], view["update"] = s.online.summary(), s.ai.summary(), s.updates.summary(!settings.UpdateManual)
		view["bin"], view["failed"] = s.copies.binView(), len(s.failed.all())
		view["share"], view["scanHours"] = hostName(), settings.ScanHours
		view["system"] = map[string]any{"version": version, "free": free, "total": total, "started": started.UTC().Format(time.RFC3339), "messages": recent.all()}
	}
	view["devices"] = devices
	view["me"] = asker
	return view, nil
}

func (s *server) admin(w http.ResponseWriter, r *http.Request) {
	query := credentials(r)
	form := r.Form
	refuse := func(text string) {
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "failed", "version": apiVersion,
			"error": map[string]any{"code": 0, "message": text}}})
	}
	accept := func(value map[string]any) {
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion, "qnapAdmin": value}})
	}
	if !s.nav.allowed(query) {
		refuse("请重新登录。")
		return
	}
	asker, admin := s.nav.isAdmin(query)
	if asker == "" {
		refuse("服务没有回应，请再试一次。")
		return
	}
	order := form.Get("do")
	name, path := form.Get("name"), form.Get("path")
	if !admin && !(order == "" || order == "password" && name == asker) {
		refuse("只有管理员可以这样做。")
		return
	}
	var err error
	switch order {
	case "":
	case "browse":
		found, err := browse(path)
		if err != nil {
			refuse(err.Error())
			return
		}
		accept(found)
		return
	case "folder-add":
		if err = s.nav.addFolder(path, name); err == nil {
			s.catalog.expect(true)
			s.nav.poke()
		}
	case "folder-rename":
		err = s.nav.renameFolder(path, name)
	case "folder-off", "folder-on":
		if err = s.nav.switchFolder(path, order == "folder-off"); err == nil {
			err = s.catalog.again()
		}
	case "folder-remove":
		if err = s.nav.removeFolder(path); err == nil {
			s.catalog.expect(true)
			s.nav.poke()
		}
	case "scan-hours":
		hours, bad := strconv.Atoi(form.Get("hours"))
		if bad != nil || !slices.Contains([]int{0, 1, 6, 24}, hours) {
			err = errors.New("请求不对。")
			break
		}
		err = s.nav.choose(func(c *choices) error { c.ScanHours = hours; return nil })
	case "user-add":
		err = s.nav.addUser(name, form.Get("password"))
	case "password":
		err = s.nav.changePassword(asker, name, form.Get("current"), form.Get("password"))
		if err == nil && name == asker {
			accept(map[string]any{}) // the old password no longer works
			return
		}
	case "user-remove":
		err = s.nav.removeUser(asker, name)
	case "user-folders":
		err = s.limit(name, form)
	case "backup":
		err = makeBackup(s.nav.data, "")
	case "restore":
		if err = askRestore(s.nav.data, name); err == nil {
			accept(map[string]any{"restarting": true})
			go func() {
				time.Sleep(time.Second)
				log.Print("重新启动，恢复备份 ", name)
				s.stop()
			}()
			return
		}
	case "doubles":
		accept(map[string]any{"list": s.catalog.doubles()})
		return
	case "online-list":
		offset, _ := strconv.Atoi(form.Get("offset"))
		list, total := s.online.review(max(0, offset), 20)
		accept(map[string]any{"list": list, "total": total})
		return
	case "online-on", "online-off", "source-on", "source-off", "online-yes", "online-no":
		err = s.online.order(order, form)
	case "ai-models":
		names, problem := s.ai.models(r.Context())
		if problem != nil {
			refuse(problem.Error())
			return
		}
		accept(map[string]any{"models": names})
		return
	case "ai-run": // goes on after this answer
		s.ai.now.Store(true)
		err = s.ai.run(s.ctx, true)
	default:
		switch {
		case order == "copies", strings.HasPrefix(order, "copies-"), strings.HasPrefix(order, "bin-"):
			if err = s.copies.order(s.ctx, order, form); err == nil {
				accept(s.copies.view(form))
				return
			}
		case order == "names", strings.HasPrefix(order, "names-"):
			if err = s.copies.nameOrder(s.ctx, order, form); err == nil {
				accept(s.copies.namesView(form))
				return
			}
		case order == "failed", strings.HasPrefix(order, "failed-"):
			s.failedOrder(order, form)
			accept(s.failedView())
			return
		case isUpdate(order):
			err = s.updates.order(r.Context(), order, s.nav)
		case strings.HasPrefix(order, "ai-"):
			if err = s.ai.order(r.Context(), order, form); err == nil && order == "ai-limit" {
				go s.ai.goOn(s.ctx) // it may have stopped at the old limit
			}
		default:
			err = errors.New("请求不对。")
		}
	}
	if err != nil {
		refuse(err.Error())
		return
	}
	view, err := s.overview(asker, admin)
	if err != nil {
		refuse(err.Error())
		return
	}
	accept(view)
}

// limit sets which folders an account may hear; "all" takes the limit away.
func (s *server) limit(name string, form url.Values) error {
	users, err := s.nav.users()
	if err != nil {
		return err
	}
	at := slices.IndexFunc(users, func(one user) bool { return one.Username == name })
	if at < 0 || users[at].Admin {
		return errors.New("只能限制家人的账号。")
	}
	ids := []int{}
	for _, text := range form["library"] {
		id, err := strconv.Atoi(text)
		if err != nil {
			return errors.New("请求不对。")
		}
		ids = append(ids, id)
	}
	if form.Get("all") != "true" && len(ids) == 0 {
		return errors.New("至少选一个目录。")
	}
	if err := s.nav.choose(func(c *choices) error {
		if form.Get("all") == "true" {
			delete(c.Limits, name)
		} else {
			c.Limits[name] = ids
		}
		return nil
	}); err != nil {
		return err
	}
	return s.nav.shareFolders()
}
