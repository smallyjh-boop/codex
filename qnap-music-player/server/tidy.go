package main

import (
	"cmp"
	"maps"
	"math"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// tidy works out clean information for every song from its tags, its file name
// and the other songs in the library. The files are never changed.

type rawSong struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Artist      string  `json:"artist"`
	Album       string  `json:"album"`
	Genre       string  `json:"genre"`
	Path        string  `json:"path"`
	LibraryPath string  `json:"libraryPath"`
	Suffix      string  `json:"suffix"`
	Year        int     `json:"year"`
	Duration    float64 `json:"duration"`
	BitRate     int     `json:"bitRate"`
	Channels    int     `json:"channels"`
	Size        int64   `json:"size"`
	Missing     bool    `json:"missing"` // the file is gone; Navidrome remembers it
	off         bool    // its folder is switched off
}

// full is where the file is.
func (s rawSong) full() string {
	if strings.HasPrefix(s.Path, s.LibraryPath+"/") {
		return s.Path
	}
	return filepath.Join(s.LibraryPath, s.Path)
}

type facts struct {
	Title    string   `json:"title"`
	Artists  []string `json:"artists,omitempty"`
	Album    string   `json:"album,omitempty"`
	Style    string   `json:"style,omitempty"`
	Language string   `json:"language,omitempty"`
	Kind     string   `json:"kind,omitempty"` // empty for songs
	Year     int      `json:"year,omitempty"`
	Double   bool     `json:"double,omitempty"` // a better copy of the same sort is in the library
	Twin     bool     `json:"twin,omitempty"`   // compressed, and there is a lossless copy
	Better   string   `json:"better,omitempty"` // which copy that is
	Off      bool     `json:"off,omitempty"`    // its folder is switched off
	Cover    bool     `json:"cover,omitempty"`  // there is one on the internet
	Online   string   `json:"online,omitempty"` // where the information comes from
	Scenes   []string `json:"scenes,omitempty"`
	Guess    bool     `json:"guess,omitempty"` // the artist is what the model thinks
}

// edit holds what the owner set by hand; it always wins.
type edit struct {
	Title    string `json:"title,omitempty"`
	Artist   string `json:"artist,omitempty"`
	Album    string `json:"album,omitempty"`
	Style    string `json:"style,omitempty"`
	Language string `json:"language,omitempty"`
	Kind     string `json:"kind,omitempty"`
}

type report struct {
	Songs    int   `json:"songs"`
	Named    int   `json:"named"`    // artist found in the file name
	Repaired int   `json:"repaired"` // garbled or with advertisements
	Nameless int   `json:"nameless"` // songs still without an artist
	Styled   int   `json:"styled"`
	Doubles  int   `json:"doubles"`
	Twins    int   `json:"twins"`
	Lossless int   `json:"lossless"`
	Spare    int64 `json:"spare"`  // bytes taken by the doubles
	Online   int   `json:"online"` // found on the internet
	AI       int   `json:"ai"`     // sorted by the model
}

var (
	styles    = []string{"流行", "民谣", "摇滚", "电子舞曲", "说唱", "爵士蓝调", "古典轻音乐", "民歌草原", "戏曲", "国风", "影视", "儿歌"}
	languages = []string{"华语", "粤语", "闽南语", "英语", "日语", "韩语", "纯音乐", "其他"}
	kinds     = []string{"歌曲", "串烧", "伴奏"}
	scenes    = []string{"开车", "运动", "安静", "睡前", "聚会", "怀旧"}
)

type rule struct {
	words *regexp.Regexp
	value string
}

func rules(list ...string) []rule {
	var made []rule
	for i := 0; i < len(list); i += 2 {
		made = append(made, rule{regexp.MustCompile(`(?i)` + list[i]), list[i+1]})
	}
	return made
}

func match(list []rule, text string) string {
	text = waltz.ReplaceAllString(text, "古典")
	if text != "" {
		for _, item := range list {
			if item.words.MatchString(text) {
				return item.value
			}
		}
	}
	return ""
}

var (
	// Used for genres; more particular ones first.
	genreRules = rules(
		`儿歌|儿童|童谣|\bchildren|\bkids?\b|nursery`, "儿歌",
		`戏曲|京剧|越剧|豫剧|黄梅戏|昆曲|粤剧|评剧|秦腔|opera, chinese`, "戏曲",
		`影视|原声(带|大碟|音乐)|^原声$|soundtrack|\bost\b|\bscore\b|\bmusicals?\b|主题曲`, "影视",
		`国风|古风|中国风`, "国风",
		`草原|民歌|民族|红歌|革命|军旅|^world$|world music|\bethnic|celtic|藏族|蒙古`, "民歌草原",
		`hip.?hop|\brap\b|说唱|嘻哈|\btrap\b`, "说唱",
		`\bjazz|\bblues\b|爵士|蓝调|\br&b|\brnb\b|\bsoul\b|\bfunk|\bbossa|\bswing\b`, "爵士蓝调",
		`民谣|弹唱|\bfolk|\bcountry\b|\bacoustic\b|singer.?songwriter|乡村|校园`, "民谣",
		`rock\b|\bmetal|metal\b|\bpunk|摇滚|\bgrunge|朋克|金属|britpop`, "摇滚",
		`\bdance\b|\belectro|\btechno|\bhouse\b|\btrance\b|\bdisco\b|dubstep|\bedm\b|\bdj\b|\bremix|舞曲|电子|电音|嗨曲|迪高|的士高|慢摇|酒吧|工体`, "电子舞曲",
		`\bclassical|古典|\bnew ?age\b|\binstrumental|轻音乐|纯音乐|钢琴|古筝|古琴|二胡|萨克斯|吉他|easy listening|\bambient|\borchestra|交响|\bpiano|\bchamber\b|\bbaroque|器乐|民乐`, "古典轻音乐",
		`\bpop|pop\b|流行|\bballad|情歌|经典老歌|成名曲|金曲`, "流行")
	titleRules = rules(
		`\bdj\b|dj版|dj[\p{Han}]|remix|舞曲|慢摇|电音`, "电子舞曲",
		`(电视剧|电影|影视|动画|动漫).{0,14}(曲|歌)|\bost\b|原声(带|大碟)`, "影视")
	folderRules = append(rules(`车载|汽车`, ""), genreRules...)
	waltz       = regexp.MustCompile(`(?:圆|小步|匈牙利|波兰|西班牙|斯拉夫)舞曲`) // not for dancing in a club
	alone       = regexp.MustCompile(`[无非含]伴奏`)                   // "无伴奏大提琴组曲" is the music itself
	backRule    = regexp.MustCompile(`(?i)伴奏|karaoke|\binstrumental\b.*(version|ver)|卡拉ok版`)
	backFolder  = regexp.MustCompile(`^伴奏|伴奏(带|曲|集|版|音乐)?$`) // a folder "卡拉OK金曲" is full of songs
	mixRule     = regexp.MustCompile(`(?i)串烧|连续(播放|舞曲|混音)|慢摇|medley|megamix|non-?stop|\bdj|dj版`)
	playRule    = regexp.MustCompile(`(?i)钢琴|古筝|古琴|二胡|萨克斯|笛子|竹笛|长笛|葫芦丝|纯音乐|轻音乐|交响|协奏|奏鸣|伴奏|instrumental`)
	yueRule     = regexp.MustCompile(`粤语|粤曲|广东歌|cantonese|cantopop|[嘅唔佢咗啲嘢喺冇哋嚟]`)
	minRule     = regexp.MustCompile(`(?i)闽南|台语|taiwanese`)
	extras      = regexp.MustCompile(`[(（\[【].*?[)）\]】]`)
)

func letters(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return r
		}
		return -1
	}, text)
}

const artistMark = "artist:" // in the edits: for all songs of an artist

var styleScenes = map[string][]string{"电子舞曲": {"开车", "运动", "聚会"}, "摇滚": {"开车", "运动"}, "说唱": {"运动", "聚会"},
	"古典轻音乐": {"安静", "睡前"}, "爵士蓝调": {"安静"}, "民谣": {"安静"}, "民歌草原": {"开车"}}

func anyOf(text string, words ...string) bool {
	return slices.ContainsFunc(words, func(word string) bool { return strings.Contains(text, word) })
}

// scenesOf says when a song fits, by rules; the model adds to it where it was asked.
func scenesOf(fact facts, path string, more []string) []string {
	if fact.Kind != "" {
		return nil
	}
	yes := map[string]bool{}
	for _, one := range append(slices.Clone(styleScenes[fact.Style]), more...) {
		yes[one] = true
	}
	around := repair(path) + fact.Album
	yes["开车"] = yes["开车"] || anyOf(around, "车载", "汽车", "自驾")
	yes["睡前"] = yes["睡前"] || anyOf(strings.ToLower(fact.Title+around), "晚安", "摇篮", "催眠", "睡眠", "助眠", "lullaby")
	yes["怀旧"] = yes["怀旧"] || fact.Year > 0 && fact.Year < 2000 || anyOf(around, "怀旧", "老歌", "经典老", "怀念")
	var list []string
	for _, one := range scenes {
		if yes[one] {
			list = append(list, one)
		}
	}
	return list
}

type draft struct {
	own    []string // artists as the files, the rules and the owner say
	song   rawSong
	fact   facts
	stem   string
	parts  []string // of the name, where the artist is still open
	past   []string // the same before the file was renamed
	dir    string
	good   bool // the artist comes from the tag
	reason bool // something was cleaned
	guess  bool // the artist is the model's guess
}

type side struct{ left, right int }

func (s side) pick(least int, share float64) int {
	total := float64(s.left + s.right)
	if s.left+s.right < least {
		return -1
	}
	if float64(s.left) >= total*share {
		return 0
	}
	if float64(s.right) >= total*share {
		return 1
	}
	return -1
}

// learned is what others said: sources on the internet and the model.
type learned struct {
	online             map[string]found
	aiArtists, aiSongs map[string]aiFact
	aiNames            map[string]string // key of a name -> how this artist is usually called
	apart              map[string]bool   // pairs that are not the same song, see pairOf
	same               map[string]bool   // pairs that are, says the model
	pins               map[string]pin    // names of songs whose files were renamed after them
}

func tidyAll(songs []rawSong, edits map[string]edit, more learned) (map[string]facts, report) {
	drafts := make([]draft, len(songs))
	known := map[string]int{} // artists, by how many songs name them
	spelling := map[string]map[string]int{}
	note := func(names []string) {
		for _, name := range names {
			key := keyOf(name)
			known[key]++
			if spelling[key] == nil {
				spelling[key] = map[string]int{}
			}
			spelling[key][name]++
		}
	}
	for i, song := range songs {
		drafts[i] = begin(song)
		if one, ok := more.pins[song.ID]; ok {
			drafts[i].fact.Title, drafts[i].fact.Artists, drafts[i].parts, drafts[i].past = one.Title, slices.Clone(one.Artists), nil, one.Parts
		}
		if drafts[i].good {
			note(drafts[i].fact.Artists)
		} else if one := more.online[song.ID]; one.State == isSure {
			note(one.Artists)
		}
	}
	sure := func(text string) bool {
		for _, name := range persons(text) {
			key := keyOf(name)
			if _, famous := singers[key]; famous || known[key] >= 2 {
				return true
			}
		}
		return false
	}

	// Which side holds the artist? Names known from elsewhere show the habit of
	// each folder and of the whole library.
	dirs := map[string]*side{}
	all := side{}
	uses := map[string]map[string]bool{} // part -> the other parts next to it
	leftOf, rightOf, sizes := map[string]map[string]bool{}, map[string]map[string]bool{}, map[string]int{}
	add := func(list map[string]map[string]bool, key, value string) {
		if list[key] == nil {
			list[key] = map[string]bool{}
		}
		list[key][value] = true
	}
	for i := range drafts {
		d := &drafts[i]
		parts := d.parts
		if d.past != nil {
			parts = d.past
		}
		if len(parts) != 2 {
			continue
		}
		if dirs[d.dir] == nil {
			dirs[d.dir] = &side{}
		}
		left, right := keyOf(parts[0]), keyOf(parts[1])
		add(uses, left, right)
		add(uses, right, left)
		add(leftOf, d.dir, left)
		add(rightOf, d.dir, right)
		sizes[d.dir]++
		if a, b := sure(parts[0]), sure(parts[1]); a != b {
			if a {
				dirs[d.dir].left++
				all.left++
			} else {
				dirs[d.dir].right++
				all.right++
			}
		}
	}
	decide := func(d *draft) int {
		a, b := sure(d.parts[0]), sure(d.parts[1])
		if a != b {
			if a {
				return 0
			}
			return 1
		}
		if at := dirs[d.dir].pick(2, 0.8); at >= 0 {
			return at
		}
		if n := sizes[d.dir]; n >= 5 { // an artist comes back, a title does not
			l, r := len(leftOf[d.dir]), len(rightOf[d.dir])
			if float64(r) <= 0.6*float64(l) {
				return 1
			}
			if float64(l) <= 0.6*float64(r) {
				return 0
			}
		}
		l, r := len(uses[keyOf(d.parts[0])]), len(uses[keyOf(d.parts[1])])
		if l >= 3 && l >= 3*r {
			return 0
		}
		if r >= 3 && r >= 3*l {
			return 1
		}
		return all.pick(20, 0.85)
	}
	result := report{Songs: len(songs)}
	for i := range drafts {
		d := &drafts[i]
		at := -1
		if _, ok := more.pins[d.song.ID]; ok {
			// as it was when the owner agreed to the name
		} else if one := more.online[d.song.ID]; one.State == isSure && one.Fix {
			d.fact.Title, d.fact.Artists, d.parts, d.guess = one.Title, one.Artists, nil, one.Guess
		} else if one := more.aiSongs[d.song.ID]; one.Artist != "" && !one.Guess && len(d.parts) == 2 {
			for i := range d.parts {
				if keyOf(d.parts[i]) == keyOf(one.Artist) {
					d.fact.Title, d.fact.Artists, d.parts = d.parts[1-i], persons(d.parts[i]), nil
					break
				}
			}
		}
		switch {
		case len(d.parts) == 2:
			if at = decide(d); at >= 0 {
				d.fact.Title = d.parts[1-at]
			}
		case len(d.parts) > 2: // artist, album and title, or a title with dashes
			last := len(d.parts) - 1
			first, end := sure(d.parts[0]), sure(d.parts[last])
			if first && !end {
				at = 0
				d.fact.Title = d.parts[last]
				if len(d.parts) == 3 && d.fact.Album == "" {
					d.fact.Album = d.parts[1]
				}
			} else if end && !first {
				at = last
				d.fact.Title = strings.Join(d.parts[:last], " - ")
			}
		case len(d.parts) == 1: // "周杰伦 晴天"
			words := strings.Fields(d.parts[0])
			if n := len(words); n >= 2 && hasHan(d.parts[0]) {
				if first, end := sure(words[0]), sure(words[n-1]); first && !end {
					d.fact.Title, d.fact.Artists = strings.Join(words[1:], " "), persons(words[0])
				} else if end && !first {
					d.fact.Title, d.fact.Artists = strings.Join(words[:n-1], " "), persons(words[n-1])
				}
			}
		}
		if at >= 0 && utf8.RuneCountInString(d.parts[at]) <= 40 {
			d.fact.Artists = persons(d.parts[at])
		}
		// What no rule and no website could tell.
		if one := more.aiSongs[d.song.ID]; one.Guess && one.Artist != "" && len(d.fact.Artists) == 0 {
			d.fact.Artists, d.guess = persons(one.Artist), true
			if one.Title != "" {
				d.fact.Title = one.Title
			}
		}
		if len(d.fact.Artists) > 0 && !d.good && !d.guess {
			result.Named++
			note(d.fact.Artists)
		}
	}

	best := map[string]string{} // one spelling for each artist
	for key, names := range spelling {
		if famous, ok := singers[key]; ok {
			best[key] = famous.name
			continue
		}
		for name, count := range names {
			if old := best[key]; old == "" || count > names[old] || count == names[old] && name < old {
				best[key] = name
			}
		}
	}
	habit := map[string]map[string]int{} // artist -> styles in their genre tags
	for i := range drafts {
		d := &drafts[i]
		seen := map[string]bool{}
		var list []string
		for _, name := range d.fact.Artists {
			if one := best[keyOf(name)]; one != "" {
				name = one
			}
			if !seen[name] {
				list = append(list, name)
			}
			seen[name] = true
		}
		d.own = list
		list = slices.Clone(list)
		for i, name := range list {
			if other := more.aiNames[keyOf(name)]; other != "" {
				if one := best[keyOf(other)]; one != "" {
					other = one
				}
				list[i] = other
			}
		}
		list = unique(list)
		d.fact.Artists = list
		d.fact.Style = match(genreRules, d.fact.Style)
		if d.fact.Style != "" {
			for _, name := range list {
				if habit[name] == nil {
					habit[name] = map[string]int{}
				}
				habit[name][d.fact.Style]++
			}
		}
	}

	found := make(map[string]facts, len(songs))
	for i := range drafts {
		d := &drafts[i]
		change := edits[d.song.ID]
		web := more.online[d.song.ID]
		if web.State == isSure {
			if d.fact.Album == "" {
				d.fact.Album = web.Album
			}
			if d.fact.Year == 0 {
				d.fact.Year = web.Year
			}
			// Written the way the shops write it, when it is the same name.
			if web.Title != "" && strings.EqualFold(letters(web.Title), letters(d.fact.Title)) {
				d.fact.Title = web.Title
			}
			d.fact.Cover, d.fact.Online = web.Cover != "", web.Source
			result.Online++
		}
		applyNames(&d.fact, change)
		if change.Artist != "" {
			d.own, d.guess = d.fact.Artists, false
		}
		d.fact.Guess = d.guess
		classify(d, habit)
		if web.State == isSure || web.State == isNear {
			if d.fact.Style == "" && d.fact.Kind == "" {
				d.fact.Style = web.Style
			}
			if web.Language != "" && d.fact.Kind == "" && !slices.Contains([]string{"日语", "韩语"}, d.fact.Language) {
				d.fact.Language = web.Language
			}
		}
		var guess aiFact
		if len(d.fact.Artists) > 0 {
			guess = more.aiArtists[keyOf(d.fact.Artists[0])]
		}
		if one, ok := more.aiSongs[d.song.ID]; ok && guess.Style == "" {
			guess = one
		}
		if d.fact.Style == "" && d.fact.Kind == "" && guess.Style != "" {
			d.fact.Style = guess.Style
			if guess.Language != "" && web.Language == "" {
				d.fact.Language = guess.Language
			}
			result.AI++
		}
		if len(d.fact.Artists) > 0 { // "all songs of this artist"
			whole := edits[artistMark+keyOf(d.fact.Artists[0])]
			if whole.Style != "" {
				d.fact.Style = whole.Style
			}
			if whole.Language != "" {
				d.fact.Language = whole.Language
			}
		}
		if change.Style != "" {
			d.fact.Style = change.Style
		}
		if change.Language != "" {
			d.fact.Language = change.Language
		}
		if slices.Contains(kinds, change.Kind) {
			d.fact.Kind = change.Kind
		}
		if d.fact.Kind == "歌曲" {
			d.fact.Kind = ""
		}
		d.fact.Scenes = scenesOf(d.fact, d.song.Path, guess.Scenes)
	}
	markDoubles(drafts, more.apart, more.same)
	for i := range drafts {
		d := &drafts[i]
		if d.reason {
			result.Repaired++
		}
		if len(d.fact.Artists) == 0 && d.fact.Kind == "" {
			result.Nameless++
		}
		if d.fact.Style != "" {
			result.Styled++
		}
		if d.fact.Twin {
			result.Twins++
		}
		if d.song.lossless() {
			result.Lossless++
		}
		if d.fact.Double {
			result.Doubles++
			result.Spare += d.song.Size
		}
		found[d.song.ID] = d.fact
	}
	return found, result
}

// begin cleans the tags and notes the parts of the name if the artist is missing.
func begin(song rawSong) draft {
	file := song.Path
	if strings.HasSuffix(file, standIn) { // stand-ins for rare formats have two endings
		file = strings.TrimSuffix(file, standIn)
		if has(rareTypes, file) {
			file = strings.TrimSuffix(file, filepath.Ext(file))
		}
	} else {
		file = strings.TrimSuffix(file, filepath.Ext(file))
	}
	d := draft{song: song, dir: filepath.Join(song.LibraryPath, filepath.Dir(song.Path)), stem: tidyName(filepath.Base(file))}
	title := tidyText(song.Title)
	if fromFile := song.Title == filepath.Base(file); fromFile || title == "" || blind.MatchString(title) {
		title = d.stem
	} else if hasHan(title) {
		title = tidyName(title)
	}
	if title == "" {
		title = strings.TrimSpace(song.Title)
	}
	artist, album := tidyText(song.Artist), tidyText(song.Album)
	if unknown.MatchString(album) {
		album = ""
	}
	d.fact = facts{Title: title, Album: album, Style: tidyText(song.Genre)}
	if song.Year > 1900 && song.Year <= time.Now().Year()+1 {
		d.fact.Year = song.Year
	}
	d.reason = repair(song.Title) != song.Title || repair(song.Artist) != song.Artist || repair(song.Album) != song.Album ||
		advert.MatchString(song.Title+" "+song.Artist+" "+song.Album)
	if artist != "" && !unknown.MatchString(artist) && strings.IndexFunc(artist, unicode.IsLetter) >= 0 {
		d.good = true
		d.fact.Artists = persons(artist)
		// "周杰伦 - 晴天" with the artist also in its own tag.
		if parts := split(title); len(parts) == 2 {
			for at := range parts {
				if key := keyOf(parts[at]); key != "" && key == keyOf(artist) {
					d.fact.Title = parts[1-at]
				}
			}
		}
		return d
	}
	d.parts = split(title)
	if len(d.parts) < 2 {
		if other := split(d.stem); len(other) > 1 {
			d.parts = other
		}
	}
	return d
}

func applyNames(fact *facts, change edit) {
	if change.Title != "" {
		fact.Title = change.Title
	}
	if change.Album != "" {
		fact.Album = change.Album
	}
	if change.Artist != "" {
		fact.Artists = persons(change.Artist)
	}
}

func unique(list []string) []string {
	var kept []string
	for _, one := range list {
		if !slices.Contains(kept, one) {
			kept = append(kept, one)
		}
	}
	return kept
}

func classify(d *draft, habit map[string]map[string]int) {
	fact := &d.fact
	folder := filepath.ToSlash(d.song.Path)
	folder = folder[:max(0, strings.LastIndex(folder, "/"))]
	genre := repair(d.song.Genre)
	around := folder + " " + fact.Album + " " + genre
	var star singer
	for _, name := range fact.Artists {
		if one, ok := singers[keyOf(name)]; ok {
			star = one
			break
		}
	}

	// The nearest folder says most; a folder named after its use says nothing.
	place := match(folderRules, fact.Album)
	parts := strings.Split(folder, "/")
	for i := len(parts) - 1; place == "" && i >= 0; i-- {
		place = match(folderRules, repair(parts[i]))
	}
	long := first(fact.Style, star.style, place) // symphonies and operas take their time

	switch minutes := d.song.Duration / 60; {
	case backRule.MatchString(alone.ReplaceAllString(fact.Title, "")),
		backFolder.MatchString(alone.ReplaceAllString(fact.Album, "")),
		backFolder.MatchString(alone.ReplaceAllString(repair(parts[len(parts)-1]), "")):
		fact.Kind = "伴奏"
	case minutes >= 20 && long != "古典轻音乐" && long != "戏曲",
		minutes >= 10 && mixRule.MatchString(fact.Title+" "+around):
		fact.Kind = "串烧"
	}
	if fact.Style == "" {
		fact.Style = match(titleRules, fact.Title)
	}
	if fact.Style == "" {
		top, total := "", 0
		for _, name := range fact.Artists {
			for style, count := range habit[name] {
				total += count
				if count > habit[name][top] || count == habit[name][top] && style < top {
					top = style
				}
			}
			if total >= 3 && float64(habit[name][top]) >= 0.6*float64(total) {
				fact.Style = top
			}
			break
		}
	}
	if fact.Style == "" {
		fact.Style = star.style
	}
	if fact.Style == "" {
		fact.Style = place
	}
	fact.Language = languageOf(fact, star, around)
}

func languageOf(fact *facts, star singer, around string) string {
	names := strings.Join(fact.Artists, " ")
	text := extras.ReplaceAllString(fact.Title, "")
	if strings.TrimSpace(text) == "" {
		text = fact.Title
	}
	in := func(table *unicode.RangeTable, s string) bool {
		return strings.IndexFunc(s, func(r rune) bool { return unicode.Is(table, r) }) >= 0
	}
	switch {
	case star.language == "纯音乐", star.name == "" && (playRule.MatchString(fact.Title) || fact.Style == "古典轻音乐"):
		return "纯音乐"
	case in(unicode.Hangul, text+names):
		return "韩语"
	case in(unicode.Hiragana, text+names), in(unicode.Katakana, text+names):
		return "日语"
	case yueRule.MatchString(strings.ToLower(fact.Title + " " + around)):
		return "粤语"
	case minRule.MatchString(fact.Title + " " + around):
		return "闽南语"
	case star.language != "":
		return star.language
	case hasHan(text), hasHan(names):
		return "华语"
	case strings.IndexFunc(text, func(r rune) bool { return unicode.Is(unicode.Latin, r) }) >= 0:
		return "英语"
	}
	return "其他"
}

const lossless = " flac ape wav wv tta tak alac aiff aif dsf dff "

func (s rawSong) lossless() bool {
	suffix := strings.ToLower(s.Suffix)
	return suffix != "" && strings.Contains(lossless, " "+suffix+" ") || suffix == "m4a" && s.BitRate >= 500
}

// told counts the tags that say something.
func (s rawSong) told() int {
	return yes(s.Artist != "") + yes(s.Album != "") + yes(s.Genre != "") + yes(s.Year > 0)
}

// video: what it takes in bits is mostly the picture.
func (s rawSong) video() bool {
	return strings.Contains(" mp4 mkv mov avi webm mpg mpeg wmv flv ", " "+strings.ToLower(s.Suffix)+" ")
}

// better sorts copies of a song: lossless first, then sound before video, then the higher bit rate, then
// the one with more in its tags.
func better(x, y rawSong) int {
	return cmp.Or(yes(y.lossless())-yes(x.lossless()), yes(x.video())-yes(y.video()), cmp.Compare(y.BitRate, x.BitRate), y.told()-x.told(), cmp.Compare(x.ID, y.ID))
}

// markDoubles keeps the best lossless and the best compressed copy of each
// song: same title, artist and length. Nothing happens to the files.
func markDoubles(drafts []draft, apart, same map[string]bool) {
	groups := map[string][]*draft{}
	placed := map[string]string{} // song -> its group
	for i := range drafts {
		d := &drafts[i]
		if d.song.off || d.song.Duration < 30 || keyOf(d.fact.Title) == "" {
			continue
		}
		if len(d.fact.Artists) == 0 || d.guess { // alone, unless the model compared it with another
			placed[d.song.ID] = d.song.ID
			groups[d.song.ID] = append(groups[d.song.ID], d)
			continue
		}
		// Which names mean the same artist may be the model's guess, and doubles can
		// be cleared by themselves: a guess must never move a file.
		names := append([]string{}, d.own...)
		sort.Strings(names)
		key := strings.ToLower(spaces.ReplaceAllString(simple.Replace(d.fact.Title), "")) + "|" + keyOf(strings.Join(names, "")) + "|" + d.fact.Kind
		groups[key] = append(groups[key], d)
		placed[d.song.ID] = key
	}
	for _, pair := range slices.Sorted(maps.Keys(same)) {
		a, b, _ := strings.Cut(pair, "|")
		one, two := placed[a], placed[b]
		if !same[pair] || apart[pair] || one == "" || two == "" || one == two {
			continue
		}
		for _, d := range groups[two] {
			placed[d.song.ID] = one
		}
		groups[one] = append(groups[one], groups[two]...)
		delete(groups, two)
	}
	for _, group := range groups {
		if len(group) < 2 {
			continue
		}
		sort.SliceStable(group, func(a, b int) bool {
			return better(group[a].song, group[b].song) < 0
		})
		// A song without an artist gets the one of its copy.
		if at := slices.IndexFunc(group, func(d *draft) bool { return len(d.fact.Artists) > 0 && !d.guess }); at >= 0 {
			for _, d := range group {
				if len(d.fact.Artists) == 0 || d.guess {
					d.fact.Title, d.fact.Artists, d.fact.Guess = group[at].fact.Title, group[at].fact.Artists, true
				}
			}
		}
		for i, d := range group {
			for _, better := range group[:i] {
				if better.fact.Double || math.Abs(better.song.Duration-d.song.Duration) > 3 || apart[pairOf(better.song.ID, d.song.ID)] {
					continue
				}
				if better.song.lossless() == d.song.lossless() {
					d.fact.Double, d.fact.Twin, d.fact.Better = true, false, better.song.ID
					break
				}
				if !d.fact.Twin { // the compressed version of a lossless one
					d.fact.Twin, d.fact.Better = true, better.song.ID
				}
			}
		}
	}
}
