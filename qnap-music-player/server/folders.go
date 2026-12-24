package main

import (
	"errors"
	"fmt"
	"hash/fnv"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"
)

// Music folders come from the .env file (up to eight) or are chosen in the
// settings, below the one folder of the NAS that the owner handed over
// (SHARE_DIR, read-only at /host).

type folder struct {
	Name  string `json:"name"`
	Host  string `json:"host"` // where it is on the NAS
	Path  string `json:"path"` // where it is in the container
	Off   bool   `json:"off,omitempty"`
	Fixed bool   `json:"-"` // from the .env file
}

// key is the folder's own place among the stand-ins.
func (f folder) key() string {
	if f.Fixed {
		return filepath.Base(f.Path)
	}
	sum := fnv.New32a()
	sum.Write([]byte(f.Path))
	return fmt.Sprintf("host-%08x", sum.Sum32())
}

type choices struct { // qnap/settings.json
	Folders      []folder         `json:"folders"`   // chosen in the settings
	Off          []string         `json:"off"`       // paths of folders from .env that are switched off
	ScanHours    int              `json:"scanHours"` // 0: only by hand
	OnlineOff    bool             `json:"onlineOff"` // nothing is asked on the internet
	SourcesOff   []string         `json:"sourcesOff"`
	UpdateManual bool             `json:"updateManual"`
	Apart        []string         `json:"apart,omitempty"`       // copies that are different songs after all
	ManualClean  bool             `json:"manualClean,omitempty"` // spare copies wait for the owner
	BinDays      *int             `json:"binDays,omitempty"`     // after that cleared files are deleted, 0: never
	NoMixes      []string         `json:"noMixes,omitempty"`     // accounts without playlists made for them
	Keep         []string         `json:"keep,omitempty"`        // files put back from the bin, never cleared by themselves
	NameKeep     []string         `json:"nameKeep,omitempty"`    // files that keep their names
	ManualNames  bool             `json:"manualNames,omitempty"` // files keep their names until the owner says so
	Limits       map[string][]int `json:"limits"`                // account -> libraries it may hear; missing: all
}

func (n *navidrome) folderList() []folder {
	n.mu.Lock()
	defer n.mu.Unlock()
	list := slices.Clone(n.fixed)
	for i := range list {
		list[i].Off = slices.Contains(n.choices.Off, list[i].Path)
	}
	return append(list, n.choices.Folders...)
}

// choose changes the settings and stores them.
func (n *navidrome) choose(change func(*choices) error) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	next := n.choices
	next.Folders, next.Off, next.Apart, next.Keep = slices.Clone(next.Folders), slices.Clone(next.Off), slices.Clone(next.Apart), slices.Clone(next.Keep)
	next.NoMixes, next.NameKeep = slices.Clone(next.NoMixes), slices.Clone(next.NameKeep)
	limits := map[string][]int{}
	for name, ids := range next.Limits {
		limits[name] = ids
	}
	next.Limits = limits
	if err := change(&next); err != nil {
		return err
	}
	if err := writeFile(n.settingsFile(), next); err != nil {
		return err
	}
	n.choices = next
	return nil
}

func (n *navidrome) settingsFile() string { return filepath.Join(n.data, "qnap", "settings.json") }

// --- the folders of the NAS

func hostRoot() string { return env("HOST_DIR", "/host") }
func hostName() string { return strings.TrimRight(os.Getenv("SHARE_DIR"), "/") }

// typed reads an address the way people write it: /share/Music as the NAS says it,
// /Music as File Station shows it, \\nas\Music or smb://nas/Music as computers do.
// Addresses without a slash in front are already below the shared folder.
func typed(address string) string {
	address = strings.TrimSpace(address)
	if len(address) > 2 && address[0] == '"' && address[len(address)-1] == '"' && strings.ContainsRune(`/\`, rune(address[1])) {
		address = address[1 : len(address)-1] // "copy as path" on Windows
	}
	if rest, ok := strings.CutPrefix(address, `\\`); ok { // the first part is the NAS
		_, address, _ = strings.Cut(strings.ReplaceAll(rest, `\`, "/"), "/")
	} else if scheme, rest, ok := strings.Cut(address, "://"); ok && !strings.Contains(scheme, "/") {
		_, address, _ = strings.Cut(rest, "/")
	}
	if below, ok := strings.CutPrefix(filepath.Clean(address)+"/", hostName()+"/"); ok {
		address = below
	}
	return strings.Trim(address, "/")
}

// The disks themselves, which QTS lists next to the folders on them.
var volume = regexp.MustCompile(`^(CACHEDEV\d+|H[DM][A-Z]|MD\d+)_DATA$`)

// inside turns an address below the shared folder into a real path, following
// links such as /share/Music -> CACHEDEV1_DATA/Music but never out of it.
func inside(relative string) (string, error) {
	if os.Getenv("SHARE_DIR") == "" {
		return "", errors.New("还没有把 NAS 的文件夹交给播放器。")
	}
	root := hostRoot()
	path := filepath.Join(root, filepath.Clean("/"+typed(relative)))
	for range 20 {
		link, at := "", root
		parts := strings.Split(strings.Trim(strings.TrimPrefix(path, root), "/"), "/")
		for i, part := range parts {
			if part == "" {
				continue
			}
			at = filepath.Join(at, part)
			info, err := os.Lstat(at)
			if err != nil {
				return "", errors.New("找不到这个文件夹。")
			}
			if info.Mode()&fs.ModeSymlink == 0 {
				continue
			}
			target, err := os.Readlink(at)
			if err != nil {
				return "", errors.New("打不开这个文件夹。")
			}
			if filepath.IsAbs(target) { // as the NAS sees it
				below, ok := strings.CutPrefix(filepath.Clean(target)+"/", hostName()+"/")
				if !ok {
					return "", errors.New("这个文件夹不在交给播放器的范围里。")
				}
				target = filepath.Join(root, below)
			} else {
				target = filepath.Join(filepath.Dir(at), target)
			}
			link = filepath.Join(append([]string{target}, parts[i+1:]...)...)
			break
		}
		if link == "" {
			if info, err := os.Stat(path); err != nil || !info.IsDir() {
				return "", errors.New("找不到这个文件夹。")
			}
			return path, nil
		}
		if link != root && !strings.HasPrefix(link, root+"/") {
			return "", errors.New("这个文件夹不在交给播放器的范围里。")
		}
		path = link
	}
	return "", errors.New("打不开这个文件夹。")
}

func relativeTo(path string) string {
	return strings.TrimPrefix(strings.TrimPrefix(path, hostRoot()), "/")
}

// browse lists the folders in one folder.
func browse(relative string) (map[string]any, error) {
	path, err := inside(relative)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, errors.New("播放器的账号没有权限看这个文件夹（.env 里的 PUID、PGID）。")
	}
	names, volumes := []string{}, []string{}
	links := 0
	music := 0
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "@") {
			continue
		}
		if entry.IsDir() && path == hostRoot() && volume.MatchString(name) {
			volumes = append(volumes, name)
		} else if entry.IsDir() {
			names = append(names, name)
		} else if entry.Type()&fs.ModeSymlink != 0 {
			if _, err := inside(filepath.Join(relativeTo(path), name)); err == nil {
				names = append(names, name)
				links++
			}
		} else if has(wholeType+rareTypes+" .ogg .opus .wma .aac .mpc ", name) {
			music++
		}
	}
	if links == 0 { // nothing else leads to what is on them
		names = append(names, volumes...)
	}
	sort.Strings(names)
	here := relativeTo(path)
	return map[string]any{"path": here, "host": hostName() + "/" + here, "top": here == "", "parent": strings.TrimPrefix(filepath.Dir("/"+here), "/"),
		"folders": names, "music": music}, nil
}

func sameFolder(a, b string) bool {
	x, errX := os.Stat(a)
	y, errY := os.Stat(b)
	return errX == nil && errY == nil && os.SameFile(x, y)
}

// overlaps finds a music folder that is the new one, holds it or lies in it. The
// same folder can be reached by two paths, so the files themselves are compared.
func (n *navidrome) overlaps(path string) string {
	list := n.folderList()
	for at := path; strings.HasPrefix(at, hostRoot()); at = filepath.Dir(at) {
		for _, item := range list {
			if sameFolder(at, item.Path) {
				return item.Host
			}
		}
	}
	found := ""
	depth := strings.Count(path, "/")
	filepath.WalkDir(path, func(at string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.IsDir() {
			return nil
		}
		if at != path {
			for _, item := range list {
				if strings.HasPrefix(at+"/", item.Path+"/") || sameFolder(at, item.Path) {
					found = item.Host
					return filepath.SkipAll
				}
			}
		}
		if strings.Count(at, "/")-depth >= 4 {
			return filepath.SkipDir
		}
		return nil
	})
	return found
}

func (n *navidrome) addFolder(relative, name string) error {
	path, err := inside(relative)
	if err != nil {
		return err
	}
	if path == hostRoot() {
		return errors.New("请选里面的一个文件夹。")
	}
	if _, err := os.ReadDir(path); err != nil {
		return errors.New("播放器的账号没有权限看这个文件夹（.env 里的 PUID、PGID）。")
	}
	if other := n.overlaps(path); other != "" {
		return fmt.Errorf("和已有的目录 %s 重叠了，歌会重复。", other)
	}
	if name = strings.TrimSpace(name); name == "" {
		name = filepath.Base(path)
	}
	item := folder{Name: name, Path: path, Host: hostName() + "/" + relativeTo(path)}
	if err := n.choose(func(c *choices) error { c.Folders = append(c.Folders, item); return nil }); err != nil {
		return err
	}
	if err := n.addFolders(); err != nil {
		n.choose(func(c *choices) error {
			c.Folders = slices.DeleteFunc(c.Folders, func(f folder) bool { return f.Path == path })
			return nil
		})
		return fmt.Errorf("没有加成：%w", err)
	}
	return nil
}

func (n *navidrome) libraryAt(path string) (library, error) {
	var libraries []library
	if err := n.call("GET", "/api/library", nil, &libraries); err != nil {
		return library{}, err
	}
	for _, item := range libraries {
		if item.Path == path {
			return item, nil
		}
	}
	return library{}, errors.New("没有这个目录。")
}

func (n *navidrome) renameFolder(path, name string) error {
	name = strings.TrimSpace(name)
	if name == "" || name == defaultName || name == tracksName {
		return errors.New("请换一个名字。")
	}
	item, err := n.libraryAt(path)
	if err != nil {
		return err
	}
	return n.call("PUT", fmt.Sprintf("/api/library/%d", item.ID), map[string]any{"id": item.ID, "name": name, "path": item.Path, "defaultNewUsers": true}, nil)
}

// switchFolder hides a folder's songs, or shows them again. Favourites and play
// counts are kept.
func (n *navidrome) switchFolder(path string, off bool) error {
	return n.choose(func(c *choices) error {
		for i := range c.Folders {
			if c.Folders[i].Path == path {
				c.Folders[i].Off = off
				return nil
			}
		}
		for _, item := range n.fixed {
			if item.Path == path {
				c.Off = slices.DeleteFunc(c.Off, func(one string) bool { return one == path })
				if off {
					c.Off = append(c.Off, path)
				}
				return nil
			}
		}
		return errors.New("没有这个目录。")
	})
}

func (n *navidrome) removeFolder(path string) error {
	if !slices.ContainsFunc(n.folderList(), func(f folder) bool { return f.Path == path && !f.Fixed }) {
		return errors.New("这个目录写在 .env 文件里，只能停用，或在那里删掉。")
	}
	item, err := n.libraryAt(path)
	if err == nil {
		if item.ID == 1 {
			return errors.New("这是主目录，只能停用。")
		}
		if err := n.call("DELETE", fmt.Sprintf("/api/library/%d", item.ID), nil, nil); err != nil {
			return err
		}
	}
	return n.choose(func(c *choices) error {
		c.Folders = slices.DeleteFunc(c.Folders, func(f folder) bool { return f.Path == path })
		return nil
	})
}

func freeSpace(path string) (free, total uint64) {
	var info syscall.Statfs_t
	if syscall.Statfs(path, &info) != nil {
		return 0, 0
	}
	return info.Bavail * uint64(info.Bsize), info.Blocks * uint64(info.Bsize)
}
