package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// 整理文件名: names files "歌手 - 歌名"; proof.go decides which, and when. Folders and
// contents stay as they are, and everything can be taken back.
//
// Navidrome knows a file without a title tag by its name: under a new name it is a
// new song, without its favourites, plays and playlists. Such a file gets the new
// name next to the old one (a second link to the same data) until everything has
// been handed over; only then the old name goes. A stop in between loses nothing,
// finish goes on at the next start.

type renamed struct {
	ID      string   `json:"id"`
	New     string   `json:"new,omitempty"` // the song's id under the new name
	From    string   `json:"from"`
	To      string   `json:"to"`
	Title   string   `json:"title"`
	Artists []string `json:"artists"`
	Blind   bool     `json:"blind,omitempty"` // Navidrome takes its title from the file name
	Done    bool     `json:"done,omitempty"`
	Back    bool     `json:"back,omitempty"`
	Undo    bool     `json:"undo,omitempty"` // only these go back, if there are any
	Why     string   `json:"why,omitempty"`  // it was left as it is
}

type round struct {
	ID   int64     `json:"id"`
	When string    `json:"when"`
	Open string    `json:"open,omitempty"` // "on" or "back": not finished
	List []renamed `json:"list"`
}

type pin struct {
	Title   string   `json:"title"`
	Artists []string `json:"artists"`
	Parts   []string `json:"parts,omitempty"` // of the old name; they show how names are written in that folder
}

// nameBook is qnap/names.json.
type nameBook struct {
	Rounds []round           `json:"rounds"`
	Moved  map[string]string `json:"moved"`            // ids from before -> ids now, for queues and songs saved on phones
	Held   map[string]bool   `json:"held,omitempty"`   // files that got their old names back
	Proved bool              `json:"proved,omitempty"` // the first files went well
	Halted string            `json:"halted,omitempty"` // or not, then nothing goes on by itself
	Pins   map[string]pin    `json:"pins"`             // what the renamed songs are called, so that no rule reads the new name differently
}

const (
	keepRounds  = 30
	renameBatch = 2000
	longestName = 200 // bytes; file systems take 255, and " (2)" or ".lrc" has to fit
	renameJob   = "正在改文件名"
	backJob     = "正在改回原名"
)

func (s *copies) namesFile() string { return filepath.Join(filepath.Dir(s.binFile), "names.json") }

func (s *copies) loadNames() {
	s.names = nameBook{Pins: map[string]pin{}, Moved: map[string]string{}, Held: map[string]bool{}}
	raw, err := os.ReadFile(s.namesFile())
	if err != nil {
		return
	}
	if err := json.Unmarshal(raw, &s.names); err != nil {
		log.Print("改名记录读不了：", err)
		os.Rename(s.namesFile(), s.namesFile()+".broken")
		s.names = nameBook{}
	}
	if s.names.Pins == nil {
		s.names.Pins = map[string]pin{}
	}
	if s.names.Held == nil {
		s.names.Held = map[string]bool{}
	}
	if s.names.Moved == nil {
		s.names.Moved = map[string]string{}
	}
}

func (s *copies) pins() map[string]pin {
	s.mu.Lock()
	defer s.mu.Unlock()
	return maps.Clone(s.names.Pins)
}

func (s *copies) saveNames() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeFile(s.namesFile(), s.names)
}

// --- the new names

var unsafeSigns = strings.NewReplacer("/", "／", `\`, "＼", ":", "：", "*", "＊", "?", "？", `"`, "＂", "<", "＜", ">", "＞", "|", "｜")

// nameFor is the file name without its ending, or "" with the reason.
func nameFor(fact facts) (string, string) {
	if len(fact.Artists) == 0 {
		return "", "不知道歌手"
	}
	if keyOf(fact.Title) == "" {
		return "", "不知道歌名"
	}
	clean := func(text string) string {
		text = strings.Map(func(r rune) rune {
			if unicode.IsControl(r) {
				return -1
			}
			return r
		}, unsafeSigns.Replace(text))
		return strings.Trim(strings.Join(strings.Fields(text), " "), " .")
	}
	artist, title := clean(strings.Join(fact.Artists, "&")), clean(fact.Title)
	name := artist + " - " + title
	switch {
	case artist == "" || title == "":
		return "", "名字里没有能用的字"
	case len(name) > longestName:
		return "", "名字太长"
	}
	return name, ""
}

func stemOf(path string) string {
	return strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
}

type proposal struct {
	song rawSong
	fact facts
	to   string
	why  string // not without the owner
	keep bool   // the owner said no
	yes  bool   // a yes of the owner is all it needs
}

// propose lists what can be renamed and what is not certain enough.
func (s *copies) propose() (ready, open []proposal, fine int, version string) {
	s.catalog.mu.Lock()
	found, songs := s.catalog.found, s.catalog.raw
	version = s.catalog.version
	s.catalog.mu.Unlock()
	proved := s.prover(songs)
	fixed := s.fixture()
	left := map[string]bool{}
	s.nav.mu.Lock()
	for _, path := range s.nav.choices.NameKeep {
		left[path] = true
	}
	s.nav.mu.Unlock()
	tried := map[string]string{}
	s.mu.Lock()
	held := maps.Clone(s.names.Held)
	for _, one := range s.names.Rounds {
		for _, item := range one.List {
			tried[item.From] = item.Why
		}
	}
	s.mu.Unlock()
	taken := make(map[string]bool, len(songs))
	for _, song := range songs {
		taken[strings.ToLower(song.full())] = true
	}
	list := slices.Clone(songs)
	slices.SortFunc(list, func(a, b rawSong) int { return cmp.Or(cmp.Compare(a.full(), b.full()), cmp.Compare(a.ID, b.ID)) })
	for _, song := range list {
		fact, ok := found[song.ID]
		path := song.full()
		if !ok || fact.Off || fixed(song) != "" {
			continue
		}
		fact, doubt := proved(song, fact)
		name, why := nameFor(fact)
		one := proposal{song: song, fact: fact, why: why}
		if name != "" {
			one.to = filepath.Join(filepath.Dir(path), name+filepath.Ext(path))
			if one.to == path {
				fine++
				continue
			}
			key := strings.ToLower(one.to)
			switch {
			case left[path]:
				one.why, one.keep = "你说过不改", true
			case held[path]:
				one.why, one.keep = "改回过原名，不再自动改", true
			case taken[key] && key != strings.ToLower(path):
				one.why = "这个文件夹里已经有同名的文件"
			case doubt != "":
				one.why, one.yes = doubt, true
			case tried[path] != "":
				one.why, one.yes = "上次没改成："+tried[path], true
			default:
				taken[key] = true
			}
		}
		if one.why != "" {
			open = append(open, one)
		} else {
			ready = append(ready, one)
		}
	}
	return ready, open, fine, version
}

// prune forgets old rounds of which nothing is left to take back; it needs the lock.
func (s *copies) prune() {
	old := len(s.names.Rounds) - keepRounds
	at := 0
	s.names.Rounds = slices.DeleteFunc(slices.Clone(s.names.Rounds), func(one round) bool {
		at++
		return at <= old && one.Open == "" && !slices.ContainsFunc(one.List, func(item renamed) bool { return item.Done })
	})
}

// --- doing it

// beside are the files that belong to a song: lyrics and pictures of the same name.
func beside(path string) []string {
	var list []string
	stem := strings.TrimSuffix(path, filepath.Ext(path))
	for _, ending := range []string{".lrc", ".LRC", ".krc", ".qrc", ".trc", ".txt", ".jpg", ".jpeg", ".png", ".webp"} {
		if info, err := os.Lstat(stem + ending); err == nil && info.Mode().IsRegular() {
			list = append(list, ending)
		}
	}
	return list
}

// link gives a file a second name; it never replaces another file.
func link(from, to string) string {
	a, err := os.Lstat(from)
	if err != nil {
		return "文件找不到了"
	}
	if !a.Mode().IsRegular() {
		return "只是一个指向别处的链接"
	}
	if b, err := os.Lstat(to); err == nil {
		if os.SameFile(a, b) && filepath.Base(from) != filepath.Base(to) {
			return "" // begun before
		}
		return "已经有同名的文件"
	}
	if err := os.Link(from, to); err != nil {
		log.Print("改文件名：", err)
		if errors.Is(err, os.ErrPermission) {
			return "没有写入权限，或磁盘不支持"
		}
		return "这个磁盘不支持"
	}
	return ""
}

// errHalf: old and new names are both there, and it has to be done again.
var errHalf = errors.New("还没转完，新旧名字都留着，过几分钟自动接着做")

// relocate moves some files of a round to their new names, or back.
func (s *copies) relocate(ctx context.Context, part []*renamed, back bool) error {
	where := func(one *renamed) (from, to string) {
		if back {
			return one.To, one.From
		}
		return one.From, one.To
	}
	_, songs := s.catalog.current()
	before := make(map[string]rawSong, len(songs))
	for _, song := range songs {
		before[song.full()] = song
	}
	var moving []*renamed
	old := map[*renamed]string{} // the ids before
	for _, one := range part {
		from, to := where(one)
		one.Why = ""
		if !exists(from) && exists(to) { // stopped just after this one
			moving = append(moving, one)
			continue
		}
		if exists(strings.TrimSuffix(from, filepath.Ext(from)) + ".cue") {
			one.Why = "有同名的 CUE 文件，它靠文件名找歌"
			continue
		}
		if one.Why = link(from, to); one.Why != "" {
			continue
		}
		old[one] = one.ID
		if back {
			old[one] = first(one.New, one.ID)
		}
		if song, ok := before[from]; ok {
			old[one] = song.ID
			one.Blind = one.Blind || song.Title == stemOf(from)
		}
		for _, ending := range beside(from) {
			a, b := strings.TrimSuffix(from, filepath.Ext(from))+ending, strings.TrimSuffix(to, filepath.Ext(to))+ending
			link(a, b)
		}
		if !one.Blind { // known by its tags, wherever it is
			if err := os.Remove(from); err != nil {
				os.Remove(to)
				one.Why = reasonOf(err)
				continue
			}
		}
		moving = append(moving, one)
	}
	if len(moving) == 0 {
		return nil
	}
	look := func() (map[string]rawSong, error) {
		if err := s.nav.scan(); err != nil {
			return nil, err
		}
		if err := s.nav.scanned(ctx); err != nil {
			return nil, err
		}
		list, err := s.catalog.read(ctx)
		now := make(map[string]rawSong, len(list))
		for _, song := range list {
			now[song.full()] = song
		}
		return now, err
	}
	// The old names of the blind ones are still there, so a failure only leaves a second name.
	undo := func(one *renamed, why string) {
		from, to := where(one)
		if a, errA := os.Lstat(from); errA == nil {
			if b, errB := os.Lstat(to); errB == nil && os.SameFile(a, b) {
				os.Remove(to)
				s.unlinkBeside(to, from)
			}
			one.Why = why
		}
	}
	fail := func(err error) error {
		for _, one := range moving {
			if from, _ := where(one); !exists(from) {
				one.Done, one.Back = !back, back
			} else {
				undo(one, "没有转好收藏和歌单")
			}
		}
		return err
	}
	now, err := look()
	if err != nil {
		return fail(err)
	}
	missing := func() bool {
		return slices.ContainsFunc(moving, func(one *renamed) bool { _, to := where(one); return now[to].ID == "" })
	}
	if missing() { // another look was already on its way and came too early
		if now, err = look(); err != nil {
			return fail(err)
		}
	}
	var moves []move
	ids := map[string]string{}
	kept := moving[:0:0]
	for _, one := range moving {
		_, to := where(one)
		song := now[to]
		if song.ID == "" && one.Blind {
			undo(one, "曲库没有认出新名字")
			if one.Why != "" {
				continue
			}
		}
		if song.ID != "" {
			one.New = song.ID
			if from := old[one]; from != "" && from != song.ID {
				moves = append(moves, move{from, song.ID})
				ids[from] = song.ID
			}
		}
		kept = append(kept, one)
	}
	moving = kept
	if len(moves) > 0 {
		if err := s.handOver(ctx, moves, true); err != nil {
			from := map[string]string{}
			for _, one := range moves {
				from[one.into] = one.drop
			}
			if other := s.relist(from); other != nil { // playlists may name either: both stay until it works
				return fmt.Errorf("%w：%w", errHalf, err)
			}
			return fail(fmt.Errorf("收藏和歌单没有转好，名字没有改：%w", err))
		}
	}
	paths := map[string]string{}
	for _, one := range moving {
		from, to := where(one)
		paths[from] = to
	}
	if err := s.carry(ids, paths); err != nil {
		return fmt.Errorf("%w：%w", errHalf, err)
	}
	s.mu.Lock()
	for _, one := range moving {
		next := pin{Title: one.Title, Artists: one.Artists, Parts: s.names.Pins[one.New].Parts}
		from, _ := where(one)
		if past := s.names.Pins[old[one]].Parts; past != nil {
			next.Parts = past
		} else if song, ok := before[from]; ok && next.Parts == nil {
			if parts := begin(song).parts; len(parts) == 2 {
				next.Parts = parts
			}
		}
		if old[one] != "" {
			delete(s.names.Pins, old[one])
		}
		if !back && one.New != "" {
			s.names.Pins[one.New] = next
		} else {
			delete(s.names.Pins, one.New)
		}
	}
	for from, to := range ids {
		for older, now := range s.names.Moved {
			if now == from {
				s.names.Moved[older] = to
			}
		}
		s.names.Moved[from] = to
	}
	for _, to := range ids {
		delete(s.names.Moved, to)
	}
	s.mu.Unlock()
	if err := s.saveNames(); err != nil { // before the old names go
		return fmt.Errorf("%w：%w", errHalf, err)
	}
	for _, one := range moving {
		from, to := where(one)
		if exists(from) && from != to {
			if err := os.Remove(from); err != nil {
				one.Why = reasonOf(err)
				continue
			}
		}
		s.unlinkBeside(from, to)
		one.Done, one.Back, one.Undo = !back, back, false
	}
	if _, err := look(); err != nil {
		log.Print("改文件名：", err)
	}
	return nil
}

// unlinkBeside takes the old names of lyrics and pictures away, unless another song uses them.
func (s *copies) unlinkBeside(from, to string) {
	stem := strings.TrimSuffix(from, filepath.Ext(from))
	entries, _ := os.ReadDir(filepath.Dir(from))
	for _, entry := range entries {
		if name := entry.Name(); stemOf(name) == filepath.Base(stem) && strings.Contains(sounds, " "+strings.ToLower(filepath.Ext(name))+" ") {
			return
		}
	}
	for _, ending := range beside(from) {
		a, errA := os.Lstat(stem + ending)
		b, errB := os.Lstat(strings.TrimSuffix(to, filepath.Ext(to)) + ending)
		if errA == nil && errB == nil && os.SameFile(a, b) {
			os.Remove(stem + ending)
		}
	}
}

const sounds = " .mp3 .flac .m4a .mp4 .aac .ogg .opus .wav .wma .ape .aif .aiff .alac .wv .tta .tak .dsf .dff .mka .mkv .webm "

// carry gives everything this program knows about a song to its new id and place.
func (s *copies) carry(ids, paths map[string]string) error {
	if err := s.catalog.moved(ids); err != nil {
		return err
	}
	if s.moved != nil {
		if err := s.moved(ids); err != nil {
			return err
		}
	}
	if err := s.nav.choose(func(c *choices) error {
		for i, path := range c.Keep {
			c.Keep[i] = first(paths[path], path)
		}
		for i, path := range c.NameKeep {
			c.NameKeep[i] = first(paths[path], path)
		}
		for i, pair := range c.Apart {
			c.Apart[i] = pairMoved(pair, ids)
		}
		return nil
	}); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for from, to := range paths {
		if s.names.Held[from] {
			delete(s.names.Held, from)
			s.names.Held[to] = true
		}
	}
	touched := false
	for i, one := range s.bin {
		if to := paths[one.Kept]; to != "" {
			s.bin[i].Kept, touched = to, true
		}
	}
	for i, set := range s.same {
		for k, id := range set {
			s.same[i][k] = first(ids[id], id)
		}
	}
	if !touched {
		return nil
	}
	return writeFile(s.binFile, s.bin)
}

func pairMoved(pair string, ids map[string]string) string {
	a, b, _ := strings.Cut(pair, "|")
	return pairOf(first(ids[a], a), first(ids[b], b))
}

// moved gives what was set by hand to the new ids.
func (c *catalog) moved(ids map[string]string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := maps.Clone(c.edits)
	for from, to := range ids {
		delete(next, to)
		if old, ok := c.edits[from]; ok {
			next[to] = old
		}
	}
	if maps.Equal(next, c.edits) {
		return nil
	}
	if err := writeFile(c.editFile, next); err != nil {
		return err
	}
	c.edits = next
	return nil
}

func (o *online) moved(ids map[string]string) {
	o.mu.Lock()
	for from, to := range ids {
		if old, ok := o.list[from]; ok {
			o.list[to] = old
			o.dirty = true
		}
	}
	o.mu.Unlock()
	o.save()
	for from, to := range ids { // lyrics found before
		if nameOnly.MatchString(from) && nameOnly.MatchString(to) {
			dir := filepath.Join(o.dir, "lyrics")
			os.Rename(filepath.Join(dir, from+".lrc"), filepath.Join(dir, to+".lrc"))
		}
	}
}

func (a *ai) moved(ids map[string]string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	songs, same := maps.Clone(a.state.Songs), map[string]bool{}
	for from, to := range ids {
		if old, ok := songs[from]; ok {
			songs[to] = old
		}
	}
	for pair, value := range a.state.Same {
		same[pairMoved(pair, ids)] = value
	}
	if len(a.state.Songs) > 0 {
		a.state.Songs = songs
	}
	if len(a.state.Same) > 0 {
		a.state.Same = same
	}
	files := maps.Clone(a.state.Files)
	for from, to := range ids {
		if old, ok := files[from]; ok {
			files[to] = old
			delete(files, from)
		}
	}
	a.state.Files = files
	return a.save()
}

// known turns ids from before a renaming into the ones of today.
func (s *copies) known(query url.Values) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for _, field := range []string{"id", "songId", "songIdToAdd"} {
		for i, id := range query[field] {
			if now := s.names.Moved[id]; now != "" {
				query[field][i], changed = now, true
			}
		}
	}
	return changed
}

// moved tells a player with saved songs what they are called now.
func (s *server) moved(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	reply := func(value map[string]any) {
		answer(w, http.StatusOK, map[string]any{"subsonic-response": value})
	}
	if !s.nav.allowed(credentials(r)) {
		reply(map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": 40, "message": "Wrong username or password"}})
		return
	}
	songs := map[string]string{}
	s.copies.mu.Lock()
	for _, id := range r.Form["id"] {
		if now := s.copies.names.Moved[id]; now != "" {
			songs[id] = now
		}
	}
	s.copies.mu.Unlock()
	reply(map[string]any{"status": "ok", "version": apiVersion, "qnapMoved": map[string]any{"songs": songs}})
}

// rename does a round, or goes on with it.
func (s *copies) rename(outer context.Context, number int64) func(ctx context.Context) error {
	return func(ctx context.Context) error {
		s.mu.Lock()
		at := slices.IndexFunc(s.names.Rounds, func(one round) bool { return one.ID == number })
		if at < 0 {
			s.mu.Unlock()
			return errors.New("没有这次改名的记录。")
		}
		one := s.names.Rounds[at]
		one.List = slices.Clone(one.List)
		s.mu.Unlock()
		back := one.Open == "back"
		some := slices.ContainsFunc(one.List, func(item renamed) bool { return item.Undo })
		var todo []*renamed
		for i := range one.List {
			if item := &one.List[i]; back && item.Done && (item.Undo || !some) || !back && !item.Done && !item.Back && item.Why == "" {
				todo = append(todo, item)
			}
		}
		store := func(open string) error {
			one.Open = open
			s.mu.Lock()
			for i := range s.names.Rounds {
				if s.names.Rounds[i].ID == number {
					s.names.Rounds[i].Open, s.names.Rounds[i].List = open, slices.Clone(one.List)
				}
			}
			s.mu.Unlock()
			return s.saveNames()
		}
		s.progress(0, len(todo))
		done := 0
		var failed error
		for part := range slices.Chunk(todo, renameBatch) {
			if ctx.Err() != nil {
				break
			}
			// A part is not left half done because the owner pressed stop.
			if failed = s.relocate(outer, part, back); failed != nil {
				break
			}
			done += len(part)
			s.progress(done, len(todo))
			if err := store(one.Open); err != nil {
				failed = err
				break
			}
		}
		if outer.Err() != nil {
			return errors.New("程序停下了，下次启动接着做。")
		}
		if errors.Is(failed, errHalf) {
			store(one.Open)
			return failed
		}
		if err := store(""); err != nil {
			return err
		}
		if err := s.catalog.update(outer); err != nil {
			log.Print("改文件名：", err)
		}
		s.changed()
		good, whys := 0, map[string]int{}
		for _, item := range todo {
			if item.Why != "" {
				whys[item.Why]++
			} else if back && item.Back || !back && item.Done {
				good++
			}
		}
		text := fmt.Sprintf("改好了 %d 首的文件名。", good)
		if back {
			text = fmt.Sprintf("%d 首改回了原来的文件名。", good)
		}
		for _, why := range slices.Sorted(maps.Keys(whys)) {
			text += fmt.Sprintf("%d 首没有改：%s。", whys[why], why)
		}
		log.Print("改文件名：", text)
		if failed != nil {
			return fmt.Errorf("%s%w", text, failed)
		}
		s.say(text)
		return nil
	}
}

// finish goes on with a round that a stop of the program or an error has cut off.
func (s *copies) finish(ctx context.Context) {
	for {
		s.mu.Lock()
		at := slices.IndexFunc(s.names.Rounds, func(one round) bool { return one.Open != "" })
		var one round
		if at >= 0 {
			one = s.names.Rounds[at]
		}
		s.mu.Unlock()
		wait := 30 * time.Second
		if _, songs := s.catalog.current(); at >= 0 && len(songs) > 0 {
			job := renameJob
			if one.Open == "back" {
				job = backJob
			}
			s.start(ctx, job, s.rename(ctx, one.ID)) // or it is at work now
			wait = 5 * time.Minute
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// --- the settings page

func (s *copies) nameOrder(ctx context.Context, order string, form url.Values) error {
	ids := form["id"]
	_, songs := s.catalog.current()
	if len(songs) == 0 {
		return errors.New("曲库还在整理，请过一会儿再看。")
	}
	switch order {
	case "names":
		return nil
	case "names-some":
		ready, open, _, _ := s.propose()
		var some []proposal
		for _, one := range append(ready, open...) {
			if slices.Contains(ids, one.song.ID) && (one.why == "" || one.yes) {
				some = append(some, one)
			}
		}
		if len(some) == 0 {
			return errors.New("这首现在改不了，请看原因。")
		}
		return s.start(ctx, renameJob, func(inner context.Context) error {
			next := s.newRound(some)
			if err := s.saveNames(); err != nil {
				return err
			}
			return s.rename(ctx, next)(inner)
		})
	case "names-back":
		number, at := int64(0), -1
		s.mu.Lock()
		for _, one := range slices.Backward(s.names.Rounds) { // its latest name
			if at = slices.IndexFunc(one.List, func(item renamed) bool { return item.Done && slices.Contains(ids, first(item.New, item.ID)) }); at >= 0 {
				number = one.ID
				break
			}
		}
		s.mu.Unlock()
		if at < 0 {
			return errors.New("没有这首歌的改名记录。")
		}
		return s.start(ctx, backJob, func(inner context.Context) error {
			return s.takeBack(ctx, inner, number, func(item renamed) bool { return slices.Contains(ids, first(item.New, item.ID)) }, true)
		})
	case "names-back-all":
		if err := s.nav.choose(func(c *choices) error { c.ManualNames = true; return nil }); err != nil {
			return err
		}
		s.stopNames()
		return s.start(ctx, backJob, func(inner context.Context) error { return s.allBack(ctx, inner) })
	case "names-auto-on", "names-auto-off":
		on := order == "names-auto-on"
		if err := s.nav.choose(func(c *choices) error { c.ManualNames = !on; return nil }); err != nil {
			return err
		}
		if !on {
			s.stopNames()
			return nil
		}
		s.mu.Lock()
		s.names.Halted = ""
		s.mu.Unlock()
		return s.saveNames()
	case "names-auto-now":
		if !s.namesWanted() {
			return errors.New("先打开自动改名。")
		}
		return s.start(ctx, namesJob, func(inner context.Context) error {
			_, err := s.renameAll(ctx, inner, func() bool { return true })
			return err
		})
	case "names-keep", "names-free":
		return s.nav.choose(func(c *choices) error {
			for _, song := range songs {
				if !slices.Contains(ids, song.ID) {
					continue
				}
				path := song.full()
				c.NameKeep = slices.DeleteFunc(c.NameKeep, func(one string) bool { return one == path })
				if order == "names-keep" {
					c.NameKeep = append(c.NameKeep, path)
				}
			}
			return nil
		})
	}
	return errors.New("请求不对。")
}

// namesView shows what is waiting, what keeps its name and why, or what was renamed.
func (s *copies) namesView(form url.Values) map[string]any {
	const size = 20
	offset, _ := strconv.Atoi(form.Get("offset"))
	offset = max(0, offset)
	wanted := strings.ToLower(strings.TrimSpace(form.Get("text")))
	auto, locked := s.namesWanted(), s.locked()
	// The page asks every two seconds while files are renamed; that need not be exact.
	s.mu.Lock()
	last := s.shownNames
	if s.job == "" || time.Since(s.shownAt) > 20*time.Second {
		last = nil
	}
	s.mu.Unlock()
	if last == nil {
		ready, open, fine, _ := s.propose()
		last = func() ([]proposal, []proposal, int) { return ready, open, fine }
		s.mu.Lock()
		s.shownNames, s.shownAt = last, time.Now()
		s.mu.Unlock()
	}
	ready, open, fine := last()
	list, count, total := []map[string]any{}, 0, 0
	add := func(from, to string, more map[string]any) {
		if !strings.Contains(strings.ToLower(from+" "+to), wanted) {
			return
		}
		if count++; count > offset && len(list) < size {
			more["from"], more["to"] = from, to
			list = append(list, more)
		}
	}
	page := form.Get("page")
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, one := range slices.Backward(s.names.Rounds) {
		for _, item := range one.List {
			if item.Done {
				if total++; page == "done" {
					add(filepath.Base(item.From), filepath.Base(item.To), map[string]any{"id": first(item.New, item.ID)})
				}
			}
		}
	}
	chosen := ready
	if page == "open" {
		chosen = open
	}
	if page != "done" {
		for _, one := range chosen {
			path, to := one.song.full(), ""
			if one.to != "" {
				to = filepath.Base(one.to)
			}
			add(filepath.Base(path), to, map[string]any{"id": one.song.ID, "why": one.why, "yes": one.yes, "keep": one.keep})
		}
	}
	return map[string]any{"busy": map[string]any{"job": s.job, "done": s.done, "total": s.total, "said": s.said},
		"auto": auto, "said": s.namesSaid, "at": s.namesAt.UTC().Format(time.RFC3339), "halted": s.names.Halted,
		"ready": len(ready), "open": len(open), "fine": fine, "done": total, "list": list, "count": count, "locked": locked}
}
