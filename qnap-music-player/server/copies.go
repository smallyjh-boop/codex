package main

import (
	"cmp"
	"context"
	"crypto/sha256"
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
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Clearing out copies of the same song. This is the only part of the program that
// touches music files, and only when the administrator asks: it moves them into a
// folder of their own below the music folder, can put them back, and deletes them
// for good when told to empty that folder or after some weeks, see bin.go. Spare copies can also be moved
// there once a day, see follow, unless that is switched off.

const binName = "重复歌曲回收"

// binned is a file in that folder.
type binned struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Artist string `json:"artist"`
	From   string `json:"from"`
	To     string `json:"to"`
	Kept   string `json:"kept"`
	Size   int64  `json:"size"`
	When   string `json:"when"`
	Doubt  string `json:"doubt,omitempty"` // why it was not deleted for good, see bin.go
	Looked string `json:"looked,omitempty"`
}

const binTime = "2006-01-02 15:04"

// move is one copy and the one that stands in for it from now on.
type move struct{ drop, into string }

type sum struct {
	Stamp string `json:"stamp"`
	Sum   string `json:"sum"`
}

type copies struct {
	binFile, sumFile string
	nav              *navidrome
	catalog          *catalog
	tracks           *tracks
	changed          func()                            // the library has to be read again
	moved            func(ids map[string]string) error // songs have new ids, see rename.go

	probe func(ctx context.Context, path string) (measure, error)
	play  func(ctx context.Context, path string) (float64, error)

	mu         sync.Mutex
	job        string // what is going on, or empty
	done       int
	total      int
	halt       context.CancelFunc
	said       string // how the last job ended
	checked    bool
	same       [][]string // songs whose files are equal byte for byte, the one to keep first
	bin        []binned
	names      nameBook
	namesSaid  string // by the last automatic renaming
	namesAt    time.Time
	shownNames func() (ready, open []proposal, fine int) // the last list, for the settings page
	shownAt    time.Time
	judged     func() map[string]aiName // what the model says about files
	auto       string                   // how the last cleaning by itself ended, and when
	autoAt     time.Time
	handed     map[string]bool // listener and song whose plays were counted over; a second try must not add them again
}

func newCopies(data string, nav *navidrome, c *catalog, t *tracks) *copies {
	s := &copies{binFile: filepath.Join(data, "qnap", "recycled.json"), sumFile: filepath.Join(data, "qnap", "sums.json"), nav: nav, catalog: c, tracks: t, handed: map[string]bool{}, probe: probeFile, play: playFile}
	if raw, err := os.ReadFile(s.binFile); err == nil {
		if err := json.Unmarshal(raw, &s.bin); err != nil {
			log.Print("回收清单读不了：", err)
			os.Rename(s.binFile, s.binFile+".broken")
			s.bin = nil
		}
	}
	// The list is written before files are moved; a stop in between leaves some that never were.
	s.bin = slices.DeleteFunc(s.bin, func(one binned) bool { return !exists(one.To) && exists(one.From) })
	c.gone = s.gone
	s.loadNames()
	c.pins = s.pins
	return s
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func (s *copies) gone() map[string]bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := make(map[string]bool, len(s.bin))
	for _, one := range s.bin {
		ids[one.ID] = true
	}
	return ids
}

// --- which songs there are several of

// rootOf is the music folder a file is in.
func (n *navidrome) rootOf(path string) string {
	best := ""
	for _, item := range n.folderList() {
		if strings.HasPrefix(path, item.Path+"/") && len(item.Path) > len(best) {
			best = item.Path
		}
	}
	return best
}

func writable(path string) bool { return syscall.Access(path, 2) == nil }

// fixture says why a song's file has to stay where it is.
func (s *copies) fixture() func(song rawSong) string {
	s.tracks.mu.Lock()
	whole := map[string]bool{}
	for _, item := range s.tracks.sources {
		whole[item.Audio] = true
	}
	s.tracks.mu.Unlock()
	known := map[string]bool{}
	return func(song rawSong) string {
		path := song.full()
		if strings.HasSuffix(path, standIn) || whole[path] {
			return "整轨专辑或特殊格式，不能单独清理"
		}
		root := s.nav.rootOf(path)
		if root == "" {
			return "不在音乐目录里"
		}
		ok, asked := known[root]
		if !asked {
			ok = writable(root)
			known[root] = ok
		}
		if !ok {
			return "这个目录是只读的"
		}
		return ""
	}
}

type group struct {
	songs []rawSong // best first
	drop  map[string]bool
	spare int64
}

// groups puts the copies of each song together. With one, a compressed copy next
// to a lossless one is too many as well.
func (s *copies) groups(one bool) []group {
	found, songs := s.catalog.current()
	fixed := s.fixture()
	byRoot := map[string]*group{}
	for _, song := range songs {
		root := song.ID
		for range 4 { // a copy, the best compressed one, the best lossless one
			better := found[root].Better
			if better == "" {
				break
			}
			root = better
		}
		if byRoot[root] == nil {
			byRoot[root] = &group{drop: map[string]bool{}}
		}
		byRoot[root].songs = append(byRoot[root].songs, song)
	}
	list := []group{}
	for _, g := range byRoot {
		if len(g.songs) < 2 {
			continue
		}
		for _, song := range g.songs {
			if fact := found[song.ID]; (fact.Double || one && fact.Twin) && fixed(song) == "" && !(song.video() && slices.ContainsFunc(g.songs, func(other rawSong) bool { return !other.video() })) {
				g.drop[song.ID] = true
				g.spare += song.Size
			}
		}
		if len(g.drop) == 0 {
			continue
		}
		slices.SortFunc(g.songs, func(a, b rawSong) int { return better(a, b) })
		list = append(list, *g)
	}
	slices.SortFunc(list, func(a, b group) int {
		return cmp.Or(cmp.Compare(b.spare, a.spare), cmp.Compare(a.songs[0].ID, b.songs[0].ID))
	})
	return list
}

// find looks for files that are equal byte for byte: first the size, then a piece
// from the middle, then everything.
func (s *copies) find(ctx context.Context) error {
	found, songs := s.catalog.current()
	fixed := s.fixture()
	bySize := map[int64][]rawSong{}
	for _, song := range songs {
		if song.Size > 0 && !found[song.ID].Off && !strings.HasSuffix(song.full(), standIn) {
			bySize[song.Size] = append(bySize[song.Size], song)
		}
	}
	old, now := map[string]sum{}, map[string]sum{}
	if raw, err := os.ReadFile(s.sumFile); err == nil {
		json.Unmarshal(raw, &old)
	}
	total := 0
	for size, list := range bySize {
		if len(list) < 2 {
			delete(bySize, size)
		} else {
			total += len(list)
		}
	}
	s.progress(0, total)
	done := 0
	same := [][]string{}
	for _, list := range bySize {
		pieces := map[string][]rawSong{}
		for _, song := range list {
			if ctx.Err() != nil {
				break
			}
			if piece, err := middle(song.full()); err == nil {
				pieces[piece] = append(pieces[piece], song)
			}
		}
		for _, alike := range pieces {
			equal := map[string][]rawSong{}
			for _, song := range alike {
				if len(alike) < 2 || ctx.Err() != nil {
					break
				}
				path := song.full()
				one := sum{Stamp: stampOf(path)}
				if known := old[path]; known.Stamp == one.Stamp {
					one = known
				} else if text, err := wholeSum(ctx, path); err == nil {
					one.Sum = text
				} else {
					continue
				}
				now[path] = one
				equal[one.Sum] = append(equal[one.Sum], song)
			}
			for _, set := range equal {
				slices.SortFunc(set, func(a, b rawSong) int {
					// One that cannot be moved is kept, then the one the list shows.
					return cmp.Or(yes(fixed(b) != "")-yes(fixed(a) != ""), yes(found[a.ID].Double)-yes(found[b.ID].Double),
						cmp.Compare(len(a.full()), len(b.full())), cmp.Compare(a.ID, b.ID))
				})
				ids := []string{}
				for i, song := range set {
					if i == 0 || fixed(song) == "" && !sameFolder(set[0].full(), song.full()) { // not two ways to one file
						ids = append(ids, song.ID)
					}
				}
				if len(ids) > 1 {
					same = append(same, ids)
				}
			}
		}
		done += len(list)
		s.progress(done, total)
	}
	if err := writeFile(s.sumFile, now); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return errors.New("已停止，下次接着查。")
	}
	s.mu.Lock()
	s.same, s.checked = same, true
	s.mu.Unlock()
	return nil
}

func yes(value bool) int {
	if value {
		return 1
	}
	return 0
}

func middle(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	piece := make([]byte, 64<<10)
	n, err := file.ReadAt(piece, max(0, info.Size()/2-int64(len(piece)/2)))
	if err != nil && err != io.EOF {
		return "", err
	}
	text := sha256.Sum256(piece[:n])
	return hex.EncodeToString(text[:]), nil
}

type stoppable struct {
	ctx context.Context
	io.Reader
}

func (r stoppable) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(b)
}

func wholeSum(ctx context.Context, path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	text := sha256.New()
	if _, err := io.CopyBuffer(text, stoppable{ctx, file}, make([]byte, 1<<20)); err != nil {
		return "", err
	}
	return hex.EncodeToString(text.Sum(nil)), nil
}

// --- moving files

// plan checks what was ticked: of every song one copy has to stay.
func (s *copies) plan(ids []string) ([]move, error) {
	wanted := map[string]bool{}
	for _, id := range ids {
		wanted[id] = true
	}
	found, _ := s.catalog.current()
	fixed := s.fixture()
	var list []move
	for _, g := range s.groups(true) {
		var kept []rawSong
		for _, song := range g.songs {
			if !wanted[song.ID] {
				kept = append(kept, song)
			}
		}
		if len(kept) == len(g.songs) {
			continue
		}
		if len(kept) == 0 {
			return nil, fmt.Errorf("“%s”至少要留一份。", found[g.songs[0].ID].Title)
		}
		for _, song := range g.songs {
			if !wanted[song.ID] {
				continue
			}
			if reason := fixed(song); reason != "" {
				return nil, fmt.Errorf("%s：%s。", shown(song), reason)
			}
			into := kept[0]
			if at := slices.IndexFunc(kept, func(one rawSong) bool { return one.lossless() == song.lossless() }); at >= 0 {
				into = kept[at]
			}
			list = append(list, move{song.ID, into.ID})
		}
	}
	if len(list) == 0 {
		return nil, errors.New("没有选中要清理的歌，或曲库刚更新过，请重新打开。")
	}
	return list, nil
}

// clear moves the files. With equal, both files must still be what was compared.
func (s *copies) clear(ctx context.Context, list []move, equal bool) error {
	found, songs := s.catalog.current()
	byID := make(map[string]rawSong, len(songs))
	for _, song := range songs {
		byID[song.ID] = song
	}
	sums := map[string]sum{}
	if equal {
		if raw, err := os.ReadFile(s.sumFile); err == nil {
			json.Unmarshal(raw, &sums)
		}
	}
	unchanged := func(path string) bool { return sums[path].Sum != "" && sums[path].Stamp == stampOf(path) }
	stamp := time.Now().Format(binTime)
	fixed := s.fixture()
	var planned []binned
	var moves []move
	taken := map[string]bool{}
	skipped := 0
	for _, one := range list {
		song, kept := byID[one.drop], byID[one.into]
		from := song.full()
		a, errA := os.Stat(from)
		b, errB := os.Stat(kept.full())
		if strings.HasSuffix(kept.full(), standIn) { // its sound is in a larger file
			s.tracks.mu.Lock()
			name, _ := filepath.Rel(s.tracks.dir, kept.full())
			audio := s.tracks.cuts[name].audio
			s.tracks.mu.Unlock()
			b, errB = os.Stat(audio)
		}
		if song.ID == "" || kept.ID == "" || errA != nil || errB != nil || os.SameFile(a, b) || b.Size() == 0 || fixed(song) != "" ||
			equal && (!unchanged(from) || !unchanged(kept.full()) || sums[from].Sum != sums[kept.full()].Sum) {
			skipped++ // changed since, or the one to keep is not there: better leave it
			continue
		}
		root := s.nav.rootOf(from)
		to := filepath.Join(root, binName, strings.TrimPrefix(from, root+"/"))
		ending := filepath.Ext(to)
		for i := 2; exists(to) || taken[to]; i++ {
			to = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(filepath.Join(root, binName, strings.TrimPrefix(from, root+"/")), ending), i, ending)
		}
		taken[to] = true
		fact := found[song.ID]
		planned = append(planned, binned{ID: song.ID, Title: fact.Title, Artist: strings.Join(fact.Artists, " / "), From: from, To: to, Kept: shown(kept), Size: a.Size(), When: stamp})
		moves = append(moves, one)
	}
	s.progress(0, len(moves))
	if len(moves) == 0 {
		return errors.New("没有清理：文件变过或找不到了，请重新查一遍。")
	}
	// Favourites and playlists first: once a file is gone they no longer show it.
	if err := s.handOver(ctx, moves, false); err != nil {
		return fmt.Errorf("收藏和歌单没有转好，文件没有动：%w", err)
	}
	s.mu.Lock()
	s.bin = append(s.bin, planned...)
	err := writeFile(s.binFile, s.bin)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	moved, failed := map[string]bool{}, ""
	var bytes int64
	for i, one := range planned {
		if ctx.Err() != nil {
			break
		}
		if err := s.shift(one.From, one.To); err != nil {
			failed = reasonOf(err)
			log.Print("清理重复：", err)
		} else {
			moved[one.To] = true
			bytes += one.Size
		}
		s.progress(i+1, len(planned))
	}
	s.mu.Lock()
	s.bin = slices.DeleteFunc(s.bin, func(one binned) bool { return taken[one.To] && !moved[one.To] })
	err = writeFile(s.binFile, s.bin)
	left := s.same[:0:0]
	away := map[string]bool{}
	for _, one := range planned {
		away[one.ID] = moved[one.To]
	}
	for _, set := range s.same {
		set = slices.DeleteFunc(slices.Clone(set), func(id string) bool { return away[id] })
		if len(set) > 1 {
			left = append(left, set)
		}
	}
	s.same = left
	s.mu.Unlock()
	s.catalog.refresh()
	s.lookAgain(ctx)
	log.Printf("清理重复：移走 %d 个文件", len(moved))
	text := fmt.Sprintf("移走了 %d 首，%.1f GB。", len(moved), float64(bytes)/1e9)
	if skipped > 0 {
		text += fmt.Sprintf("跳过 %d 首（文件变过、找不到，或其实是同一个文件）。", skipped)
	}
	if failed != "" {
		text += fmt.Sprintf("%d 首没有移成：%s", len(planned)-len(moved), failed)
	}
	s.say(text)
	return err
}

func reasonOf(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission), errors.Is(err, syscall.EROFS):
		return "播放器的账号没有写入权限（.env 里的 PUID、PGID）。"
	case errors.Is(err, syscall.EXDEV):
		return "文件在另一个磁盘上。"
	case errors.Is(err, os.ErrExist):
		return "原来的位置已经有同名的文件。"
	}
	return "文件找不到或移不动。"
}

// shift never writes over a file, and tells the library to ignore the bin.
func (s *copies) shift(from, to string) error {
	if exists(to) {
		return fmt.Errorf("%s: %w", to, os.ErrExist)
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o775); err != nil {
		return err
	}
	if root, _, ok := strings.Cut(to, "/"+binName+"/"); ok {
		mark := filepath.Join(root, binName, ".ndignore")
		if !exists(mark) {
			if err := os.WriteFile(mark, nil, 0o664); err != nil {
				return err
			}
		}
	}
	return os.Rename(from, to)
}

func (s *copies) lookAgain(ctx context.Context) {
	if err := s.nav.scan(); err != nil {
		log.Print("清理重复：", err)
	} else {
		s.nav.scanned(ctx)
	}
	s.changed()
}

// restore puts files back; without ids all of them.
func (s *copies) restore(ctx context.Context, ids []string) error {
	s.mu.Lock()
	var list []binned
	for _, one := range s.bin {
		if len(ids) == 0 || slices.Contains(ids, one.ID) {
			list = append(list, one)
		}
	}
	s.mu.Unlock()
	// What is wanted back is not cleared again behind the owner's back.
	if err := s.nav.choose(func(c *choices) error {
		known := map[string]bool{}
		for _, path := range c.Keep {
			known[path] = true
		}
		for _, one := range list {
			if !known[one.From] {
				known[one.From] = true
				c.Keep = append(c.Keep, one.From)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	back, failed := map[string]bool{}, ""
	for i, one := range list {
		if ctx.Err() != nil {
			break
		}
		if err := s.shift(one.To, one.From); err != nil {
			failed = reasonOf(err)
			log.Print("放回：", err)
		} else {
			back[one.To] = true
			tidyUp(filepath.Dir(one.To))
		}
		s.progress(i+1, len(list))
	}
	s.catalog.expect(true)
	err := s.strike(back)
	s.lookAgain(ctx)
	text := fmt.Sprintf("放回了 %d 首。", len(back))
	if failed != "" {
		text += fmt.Sprintf("%d 首没有放回：%s", len(list)-len(back), failed)
	}
	s.say(text)
	return err
}

func (s *copies) strike(paths map[string]bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bin = slices.DeleteFunc(s.bin, func(one binned) bool { return paths[one.To] })
	return writeFile(s.binFile, s.bin)
}

// tidyUp removes empty folders inside the bin.
func tidyUp(dir string) {
	for strings.Contains(dir, "/"+binName+"/") && os.Remove(dir) == nil {
		dir = filepath.Dir(dir)
	}
}

// --- once a day, unless switched off

const autoJob = "正在自动清理"

func (s *copies) wanted() bool {
	s.nav.mu.Lock()
	defer s.nav.mu.Unlock()
	return !s.nav.choices.ManualClean
}

// follow clears spare copies, and what is old in the bin, once a day while nobody listens.
func (s *copies) follow(ctx context.Context, quiet func() bool) {
	var last time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(10 * time.Minute):
		}
		if !s.wanted() && s.days() <= 0 {
			last = time.Time{} // switched on again, it starts soon
		} else if time.Since(last) >= 24*time.Hour && quiet() && s.start(ctx, autoJob, s.daily) == nil {
			last = time.Now()
		}
	}
}

// automatic clears the spare copies first, which leaves fewer files to compare.
func (s *copies) automatic(ctx context.Context) error {
	var said []string
	clear := func(list []move, equal bool) error {
		if !s.wanted() {
			return errors.New("已停止。")
		}
		if len(list) == 0 {
			return nil
		}
		err := s.clear(ctx, list, equal)
		s.mu.Lock()
		if err == nil {
			said = append(said, s.said)
		}
		s.mu.Unlock()
		return cmp.Or(err, ctx.Err())
	}
	err := clear(s.spare(), false)
	if err == nil {
		if err = s.find(ctx); err == nil {
			err = clear(s.alike(true), true)
		}
	}
	if errors.Is(err, context.Canceled) {
		err = errors.New("已停止，下次接着做。")
	}
	if err != nil {
		said = append(said, err.Error())
	}
	if len(said) == 0 {
		said = append(said, "没有要清理的。")
	}
	if locked := s.locked(); len(locked) > 0 {
		said = append(said, strings.Join(locked, "、")+" 只能读，里面的清理不了。")
	}
	s.mu.Lock()
	s.auto, s.autoAt = strings.Join(said, ""), time.Now()
	s.said = s.auto
	s.mu.Unlock()
	if err != nil {
		return errors.New(s.auto)
	}
	return nil
}

// locked are the music folders in which nothing can be moved.
func (s *copies) locked() []string {
	list := []string{}
	for _, item := range s.nav.folderList() {
		if !item.Off && !writable(item.Path) {
			list = append(list, item.Host)
		}
	}
	return list
}

// careful says whether a file may go in favour of another without anybody
// looking. Everything the owner or a listener could miss stays: files put back
// before, songs said to be different, and copies in another folder than the one
// kept while some accounts may not hear every folder.
func (s *copies) careful() func(drop, into rawSong) bool {
	s.nav.mu.Lock()
	defer s.nav.mu.Unlock()
	limited := len(s.nav.choices.Limits) > 0
	keep, apart := map[string]bool{}, map[string]bool{}
	for _, path := range s.nav.choices.Keep {
		keep[path] = true
	}
	for _, pair := range s.nav.choices.Apart {
		apart[pair] = true
	}
	return func(drop, into rawSong) bool {
		return !keep[drop.full()] && !apart[pairOf(drop.ID, into.ID)] && (!limited || drop.LibraryPath == into.LibraryPath)
	}
}

// spare lists the copies next to a better one of the same sort: of every song the
// best lossless and the best compressed file stay, and a video next to the sound.
func (s *copies) spare() []move {
	found, songs := s.catalog.current()
	byID := make(map[string]rawSong, len(songs))
	for _, song := range songs {
		byID[song.ID] = song
	}
	fixed, may := s.fixture(), s.careful()
	var list []move
	for _, song := range songs {
		fact := found[song.ID]
		into, known := byID[fact.Better]
		if fact.Double && known && fixed(song) == "" && may(song, into) && !(song.video() && !into.video()) {
			list = append(list, move{song.ID, into.ID})
		}
	}
	return list
}

// alike lists what can go of the files that are equal byte for byte.
func (s *copies) alike(careful bool) []move {
	_, songs := s.catalog.current()
	byID := make(map[string]rawSong, len(songs))
	for _, song := range songs {
		byID[song.ID] = song
	}
	may := s.careful()
	s.mu.Lock()
	defer s.mu.Unlock()
	var list []move
	for _, set := range s.same {
		for _, id := range set[1:] {
			if !careful || may(byID[id], byID[set[0]]) {
				list = append(list, move{id, set[0]})
			}
		}
	}
	return list
}

// --- what listeners keep about a song

// as asks Navidrome for another account; the Subsonic part also tells of errors.
func (n *navidrome) as(name, method, path string, form url.Values, into any) error {
	var body io.Reader
	if form != nil {
		for key, value := range map[string]string{"f": "json", "c": "qnap", "v": apiVersion, "u": name} {
			form.Set(key, value)
		}
		body = strings.NewReader(form.Encode())
	}
	request, err := http.NewRequest(method, n.base+path, body)
	if err != nil {
		return err
	}
	request.Header.Set(n.header, name)
	if form != nil {
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	response, err := n.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		return fmt.Errorf("%s: HTTP %d", path, response.StatusCode)
	}
	if into != nil {
		return json.NewDecoder(response.Body).Decode(into)
	}
	var answer struct {
		Response struct {
			Status string
			Error  struct{ Message string }
		} `json:"subsonic-response"`
	}
	if err := json.NewDecoder(response.Body).Decode(&answer); err != nil {
		return err
	}
	if answer.Response.Status != "ok" {
		return fmt.Errorf("%s: %s", path, answer.Response.Error.Message)
	}
	return nil
}

type liked struct {
	ID      string `json:"id"`
	Starred bool   `json:"starred"`
	Rating  int    `json:"rating"`
	Count   int    `json:"playCount"`
	Played  string `json:"playDate"`
}

const manyPlays = 300 // more are not counted over, one request each would take too long

// handOver gives the stars, plays and places in playlists of a song to another. With
// one, both are the same file under two names: the other gets exactly what the first has.
func (s *copies) handOver(ctx context.Context, moves []move, one bool) error {
	users, err := s.nav.users()
	if err != nil {
		return err
	}
	into := map[string]string{}
	for _, one := range moves {
		into[one.drop] = one.into
	}
	for _, listener := range users {
		for part := range slices.Chunk(moves, 60) {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			query := url.Values{"_start": {"0"}, "_end": {"200"}}
			for _, one := range part {
				query.Add("id", one.drop)
				if !slices.Contains(query["id"], one.into) {
					query.Add("id", one.into)
				}
			}
			var list []liked
			if err := s.nav.as(listener.Username, "GET", "/api/song?"+query.Encode(), nil, &list); err != nil {
				return err
			}
			known := map[string]liked{}
			for _, one := range list {
				known[one.ID] = one
			}
			star, unstar, plays := url.Values{}, url.Values{}, url.Values{}
			for _, pair := range part {
				old, ok := known[pair.drop]
				kept, both := known[pair.into]
				if !ok || !both {
					if one && ok { // otherwise this listener may not hear the folder
						return errors.New("曲库还没有看到新名字")
					}
					continue
				}
				if one && kept.Starred && !old.Starred {
					unstar.Add("id", pair.into)
				}
				if old.Starred && !kept.Starred {
					star.Add("id", pair.into)
				}
				if old.Rating > kept.Rating || one && old.Rating != kept.Rating {
					if err := s.nav.as(listener.Username, "POST", "/rest/setRating", url.Values{"id": {pair.into}, "rating": {strconv.Itoa(old.Rating)}}, nil); err != nil {
						return err
					}
					kept.Rating = old.Rating
					known[pair.into] = kept
				}
				played, err := time.Parse(time.RFC3339, old.Played)
				if err != nil {
					played = time.Now()
				}
				count := old.Count
				if one {
					count = max(0, old.Count-kept.Count)
				} else if s.handed[listener.Username+"|"+pair.drop] {
					continue
				}
				for range min(count, manyPlays) {
					plays.Add("id", pair.into)
					plays.Add("time", strconv.FormatInt(played.UnixMilli(), 10))
				}
			}
			if len(unstar) > 0 {
				if err := s.nav.as(listener.Username, "POST", "/rest/unstar", unstar, nil); err != nil {
					return err
				}
			}
			if len(star) > 0 {
				if err := s.nav.as(listener.Username, "POST", "/rest/star", star, nil); err != nil {
					return err
				}
			}
			for len(plays["id"]) > 0 {
				n := min(200, len(plays["id"]))
				one := url.Values{"id": plays["id"][:n], "time": plays["time"][:n], "submission": {"true"}}
				if err := s.nav.as(listener.Username, "POST", "/rest/scrobble", one, nil); err != nil {
					return err
				}
				plays["id"], plays["time"] = plays["id"][n:], plays["time"][n:]
			}
			for _, pair := range part {
				if !one {
					s.handed[listener.Username+"|"+pair.drop] = true
				}
			}
		}
	}
	if err := s.relist(into); err != nil {
		return err
	}
	if one {
		return nil // see carry
	}
	return s.catalog.inherit(moves)
}

// relist puts other songs in the places of some in all playlists.
func (s *copies) relist(into map[string]string) error {
	var lists []struct {
		ID    string          `json:"id"`
		Owner string          `json:"ownerName"`
		Rules json.RawMessage `json:"rules"`
	}
	if err := s.nav.call("GET", "/api/playlist", nil, &lists); err != nil {
		return err
	}
	for _, one := range lists {
		if len(one.Rules) > 0 && string(one.Rules) != "null" {
			continue // fills itself
		}
		var entries []struct {
			Song string `json:"mediaFileId"`
		}
		if err := s.nav.as(one.Owner, "GET", "/api/playlist/"+url.PathEscape(one.ID)+"/tracks", nil, &entries); err != nil {
			return err
		}
		have := map[string]bool{}
		for _, entry := range entries {
			have[entry.Song] = true
		}
		ids, touched := []string{}, false
		for _, entry := range entries {
			if kept := into[entry.Song]; kept != "" {
				touched = true
				if have[kept] { // both were in the list
					continue
				}
				have[kept] = true
				entry.Song = kept
			}
			ids = append(ids, entry.Song)
		}
		if touched {
			if err := s.nav.as(one.Owner, "POST", "/rest/createPlaylist", url.Values{"playlistId": {one.ID}, "songId": ids}, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

// --- the settings page

func (s *copies) progress(done, total int) {
	s.mu.Lock()
	s.done, s.total = done, total
	s.mu.Unlock()
}

func (s *copies) say(text string) {
	s.mu.Lock()
	s.said = text
	s.mu.Unlock()
}

// start lets one job run at a time; it goes on when the page is closed.
func (s *copies) start(ctx context.Context, name string, work func(ctx context.Context) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.job != "" {
		return fmt.Errorf("%s，请等一下。", s.job)
	}
	ctx, s.halt = context.WithCancel(ctx)
	s.job, s.done, s.total, s.said = name, 0, 0, ""
	stop := s.halt
	go func() {
		defer stop()
		err := work(ctx)
		if err != nil {
			log.Print(name, "：", err)
		}
		s.mu.Lock()
		if err != nil {
			s.said = err.Error()
		}
		s.job = ""
		s.mu.Unlock()
	}()
	return nil
}

func (s *copies) order(ctx context.Context, order string, form url.Values) error {
	ids := form["id"]
	switch order {
	case "copies":
		return nil
	case "copies-find":
		return s.start(ctx, "正在比较文件", s.find)
	case "copies-stop":
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.job != "" {
			s.halt()
		}
		return nil
	case "copies-same":
		list := s.alike(false)
		if len(list) == 0 {
			return errors.New("没有完全一样的文件。")
		}
		return s.start(ctx, "正在清理", func(ctx context.Context) error { return s.clear(ctx, list, true) })
	case "copies-auto-on", "copies-auto-off":
		on := order == "copies-auto-on"
		if err := s.nav.choose(func(c *choices) error { c.ManualClean = !on; return nil }); err != nil {
			return err
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if !on && s.job == autoJob {
			s.halt()
		}
		return nil
	case "copies-auto-now":
		if !s.wanted() {
			return errors.New("先打开自动清理。")
		}
		return s.start(ctx, autoJob, s.daily)
	case "copies-clear":
		list, err := s.plan(ids)
		if err != nil {
			return err
		}
		return s.start(ctx, "正在清理", func(ctx context.Context) error { return s.clear(ctx, list, false) })
	case "copies-apart":
		if len(ids) < 2 {
			return errors.New("请求不对。")
		}
		if err := s.nav.choose(func(c *choices) error {
			for _, other := range ids[1:] {
				if pair := pairOf(ids[0], other); !slices.Contains(c.Apart, pair) {
					c.Apart = append(c.Apart, pair)
				}
			}
			return nil
		}); err != nil {
			return err
		}
		return s.catalog.again()
	case "bin-restore":
		return s.start(ctx, "正在放回", func(ctx context.Context) error { return s.restore(ctx, ids) })
	case "bin-empty":
		return s.start(ctx, "正在核实、删除", func(ctx context.Context) error { return s.empty(ctx, form.Get("doubtful") == "true") })
	case "bin-days":
		return s.setDays(form)
	}
	return errors.New("请求不对。")
}

func pairOf(a, b string) string { return min(a, b) + "|" + max(a, b) }

func (s *copies) view(form url.Values) map[string]any {
	const size = 20
	offset, _ := strconv.Atoi(form.Get("offset"))
	offset = max(0, offset)
	found, songs := s.catalog.current()
	sizes := make(map[string]int64, len(songs))
	for _, song := range songs {
		sizes[song.ID] = song.Size
	}
	s.mu.Lock()
	busy := map[string]any{"job": s.job, "done": s.done, "total": s.total, "said": s.said}
	same, equal, checked := 0, int64(0), s.checked
	for _, set := range s.same {
		for _, id := range set[1:] {
			same, equal = same+1, equal+sizes[id]
		}
	}
	bin := slices.Clone(s.bin)
	auto, autoAt := s.auto, ""
	if !s.autoAt.IsZero() {
		autoAt = s.autoAt.UTC().Format(time.RFC3339)
	}
	s.mu.Unlock()
	view := map[string]any{"busy": busy, "same": same, "sameSize": equal, "checked": checked, "auto": s.wanted(), "autoSaid": auto, "autoAt": autoAt}
	var inBin int64
	doubts := 0
	for _, one := range bin {
		inBin += one.Size
		doubts += yes(one.Doubt != "")
	}
	slices.Reverse(bin) // the latest first
	view["bin"], view["binSize"], view["binDays"], view["doubts"] = len(bin), inBin, s.days(), doubts
	if form.Get("bin") == "true" {
		list := []map[string]any{}
		for _, one := range bin[min(offset, len(bin)):min(offset+size, len(bin))] {
			list = append(list, map[string]any{"id": one.ID, "title": one.Title, "artist": one.Artist, "file": s.nav.hostPath(one.From),
				"kept": s.nav.hostPath(one.Kept), "size": one.Size, "when": one.When, "doubt": one.Doubt})
		}
		view["list"], view["count"] = list, len(bin)
		return view
	}
	groups := s.groups(form.Get("one") == "true")
	fixed := s.fixture()
	drop, spare := 0, int64(0)
	for _, g := range groups {
		drop, spare = drop+len(g.drop), spare+g.spare
	}
	list := []map[string]any{}
	for _, g := range groups[min(offset, len(groups)):min(offset+size, len(groups))] {
		copies := []map[string]any{}
		for _, song := range g.songs {
			fact := found[song.ID]
			copies = append(copies, map[string]any{"id": song.ID, "title": fact.Title, "file": s.nav.hostPath(shown(song)), "suffix": song.Suffix, "lossless": song.lossless(),
				"rate": song.BitRate, "size": song.Size, "duration": song.Duration, "drop": g.drop[song.ID], "fixed": fixed(song)})
		}
		best := found[g.songs[0].ID]
		list = append(list, map[string]any{"title": best.Title, "artist": strings.Join(best.Artists, " / "), "copies": copies})
	}
	view["list"], view["count"], view["drop"], view["dropSize"] = list, len(groups), drop, spare
	view["locked"] = s.locked()
	return view
}

// binView shows the bins next to the music folders they are in.
func (s *copies) binView() []map[string]any {
	s.mu.Lock()
	bin := slices.Clone(s.bin)
	s.mu.Unlock()
	list := []map[string]any{}
	for _, item := range s.nav.folderList() {
		count, size := 0, int64(0)
		for _, one := range bin {
			if strings.HasPrefix(one.To, filepath.Join(item.Path, binName)+"/") {
				count, size = count+1, size+one.Size
			}
		}
		if count > 0 {
			list = append(list, map[string]any{"host": item.Host + "/" + binName, "count": count, "size": size})
		}
	}
	return list
}

// hostPath is the address as the NAS shows it.
func (n *navidrome) hostPath(path string) string {
	root := n.rootOf(path)
	for _, item := range n.folderList() {
		if item.Path == root && root != "" {
			return item.Host + strings.TrimPrefix(path, root)
		}
	}
	return path
}
