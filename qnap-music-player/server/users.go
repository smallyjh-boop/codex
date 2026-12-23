package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
)

type user struct {
	ID       string `json:"id"`
	Username string `json:"userName"`
	Admin    bool   `json:"isAdmin"`
}

var errBadUser = errors.New("请填用户名，密码至少 6 位。")

// isAdmin asks Navidrome, so a changed role counts at once.
func (n *navidrome) isAdmin(query url.Values) (string, bool) {
	who := url.Values{"username": {query.Get("u")}}
	for key, value := range query {
		who[key] = value
	}
	var answer struct {
		User struct {
			Username  string
			AdminRole bool
		}
	}
	ok := n.ask("getUser", who, &answer)
	return answer.User.Username, ok && answer.User.AdminRole
}

func (n *navidrome) users() ([]user, error) {
	var list []user
	err := n.call("GET", "/api/user", nil, &list)
	return list, err
}

// shareFolders lets every account hear all folders, also those added later.
func (n *navidrome) shareFolders() error {
	var libraries []library
	if err := n.call("GET", "/api/library", nil, &libraries); err != nil {
		return err
	}
	ids := []int{}
	for _, item := range libraries {
		ids = append(ids, item.ID)
	}
	list, err := n.users()
	for _, item := range list {
		if !item.Admin && err == nil {
			err = n.call("PUT", "/api/user/"+url.PathEscape(item.ID)+"/library", map[string]any{"libraryIds": ids}, nil)
		}
	}
	return err
}

func (n *navidrome) addUser(name, password string) error {
	if name = strings.TrimSpace(name); name == "" || len(password) < 6 {
		return errBadUser
	}
	list, err := n.users()
	if err != nil {
		return err
	}
	for _, item := range list {
		if strings.EqualFold(item.Username, name) {
			return errors.New("这个用户名已经有了。")
		}
	}
	if err := n.call("POST", "/api/user", map[string]any{"userName": name, "name": name, "password": password, "isAdmin": false}, nil); err != nil {
		return err
	}
	return n.shareFolders()
}

func (n *navidrome) changePassword(asker, name, current, password string) error {
	if len(password) < 6 {
		return errBadUser
	}
	list, err := n.users()
	if err != nil {
		return err
	}
	for _, item := range list {
		if item.Username != name {
			continue
		}
		if name == asker {
			salt := "qnap-check"
			if !n.ask("ping", url.Values{"u": {name}, "t": {token(current, salt)}, "s": {salt}, "f": {"json"}, "v": {apiVersion}, "c": {"qnap"}}, nil) {
				return errors.New("现在的密码不对。")
			}
		}
		err := n.call("PUT", "/api/user/"+url.PathEscape(item.ID), map[string]any{
			"id": item.ID, "userName": item.Username, "name": item.Username, "isAdmin": item.Admin,
			"changePassword": true, "currentPassword": current, "password": password,
		}, nil)
		n.forget()
		return err
	}
	return errors.New("没有这个账号。")
}

func (n *navidrome) removeUser(asker, name string) error {
	if name == asker {
		return errors.New("不能删除自己。")
	}
	list, err := n.users()
	if err != nil {
		return err
	}
	for _, item := range list {
		if item.Username == name {
			err := n.call("DELETE", "/api/user/"+url.PathEscape(item.ID), nil, nil)
			n.forget()
			return err
		}
	}
	return errors.New("没有这个账号。")
}

// usersPage lists, adds, changes and removes accounts. Everyone may change
// their own password; the rest is for the administrator.
func (s *server) usersPage(w http.ResponseWriter, r *http.Request) {
	refuse := func(code int, text string) { answer(w, code, map[string]string{"error": text}) }
	query := credentials(r)
	if !s.nav.allowed(query) {
		refuse(http.StatusUnauthorized, "请重新登录。")
		return
	}
	asker, admin := s.nav.isAdmin(query)
	if asker == "" {
		refuse(http.StatusBadGateway, "服务没有回应，请再试一次。")
		return
	}
	if r.Method == http.MethodPost {
		var order struct{ Action, Username, Current, Password string }
		if r.Header.Get("Content-Type") != "application/json" ||
			json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&order) != nil {
			refuse(http.StatusBadRequest, "请求不对。")
			return
		}
		if !admin && !(order.Action == "password" && order.Username == asker) {
			refuse(http.StatusForbidden, "只有管理员可以这样做。")
			return
		}
		var err error
		switch order.Action {
		case "add":
			err = s.nav.addUser(order.Username, order.Password)
		case "password":
			err = s.nav.changePassword(asker, order.Username, order.Current, order.Password)
		case "remove":
			err = s.nav.removeUser(asker, order.Username)
		default:
			err = errors.New("请求不对。")
		}
		if err != nil {
			refuse(http.StatusBadRequest, err.Error())
			return
		}
	}
	list := []user{}
	if admin {
		var err error
		if list, err = s.nav.users(); err != nil {
			refuse(http.StatusBadGateway, err.Error())
			return
		}
	}
	answer(w, http.StatusOK, map[string]any{"admin": admin, "users": list})
}
