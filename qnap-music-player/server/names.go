package main

import (
	_ "embed"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// --- readable text

const western = "€\x00‚ƒ„…†‡ˆ‰Š‹Œ\x00Ž\x00\x00‘’“”•–—˜™š›œ\x00žŸ" // Windows-1252, 0x80 to 0x9f

func isHan(r rune) bool { return unicode.Is(unicode.Han, r) }

func hasHan(text string) bool { return strings.IndexFunc(text, isHan) >= 0 }

// repair undoes Chinese saved as GBK but read as Western letters. The browser
// does the same in web/text.js.
func repair(text string) string {
	table := []rune(western)
	var raw []byte
	high, pairs, run := 0, 0, 0
	for _, r := range text + " " {
		code := -1
		if r <= 0xff {
			code = int(r)
		} else {
			for i, w := range table {
				if w == r && w != 0 {
					code = 0x80 + i
				}
			}
		}
		if code < 0 {
			return text // read correctly already
		}
		if code >= 0x80 {
			high++
			run++
		} else {
			if run > 1 {
				pairs += run
			}
			run = 0
		}
		raw = append(raw, byte(code))
	}
	raw = raw[:len(raw)-1]
	if high < 4 {
		return text
	}
	for _, cut := range []int{0, 1} { // old tags end after 30 bytes, sometimes inside a character
		read, err := simplifiedchinese.GB18030.NewDecoder().Bytes(raw[:len(raw)-cut])
		if err != nil || strings.ContainsRune(string(read), utf8.RuneError) {
			continue
		}
		common := 0
		for _, r := range string(read) {
			if isHan(r) || r >= 0x3000 && r <= 0x303f || r >= 0xff00 && r <= 0xffef || r == '·' {
				common++
			}
		}
		if common >= 2 && float64(common*2) >= float64(high)*0.8 && float64(pairs) >= float64(high)*0.8 {
			return string(read)
		}
		return text
	}
	return text
}

var (
	advert  = regexp.MustCompile(`(?i)www\.|https?:|\.(com|net|cn|cc|org)\b|q\s*q\s*群?\s*[:：]?\s*\d{5,}|客服|微信|公众号|\d{8,}`)
	adParts = regexp.MustCompile(`(?i)[\[【(（《<]?\s*(https?://)?(www\.)?[a-z0-9-]+\.(com|net|cn|cc|org)(\.cn)?(/\S*)?\s*[\]】)）》>]?` +
		`|[_\-\s]*(客服|微信|公众号)\s*(vx|[vV])?[_:：\s]*[a-zA-Z0-9_]*|[\[【(（]?\s*(qq|QQ)\s*群?\s*[:：]?\s*\d{5,}\s*[\]】)）]?`)
	unknown = regexp.MustCompile(`(?i)^\W*(unknown( artist| album)?|未知(歌手|艺术家|艺人|专辑)?|佚名|various( artists)?|va|群星|华语群星|未知)\W*$`)
	number  = regexp.MustCompile(`^\s*[(\[【]?\d{1,4}\s*[)\]】]?\s*[.、．_\-—\s)]\s*`)
	copied  = regexp.MustCompile(`(_\d{1,2}|\s*\(\d{1,2}\)|\s*- ?副本)$`)
	quality = regexp.MustCompile(`(?i)[\[【(（]\s*(flac|ape|wav|dsd\d*|hi-?res|sq|hq|无损(音乐|音质|版)?|[超]?高音质|高品质|高清(版|mv)?|超清|母带(版)?|官方(版|mv|完整版)?|完整版|原版|动态歌词|歌词版|mv|hd|4k|official\s*(music\s*)?(video|audio|mv)?|lyrics?(\s*video)?|\d{3}\s*k(bps)?|mqms\d?)\s*[\]】)）]|[_\-\s]+(mqms\d?|\[mqms\d?\])$`)
	blind   = regexp.MustCompile(`(?i)^(track|音轨|曲目|audio ?track)\s*\d+$`)
	spaces  = regexp.MustCompile(`\s+`)
)

func tidyText(text string) string {
	text = repair(strings.TrimSpace(text))
	if advert.MatchString(text) {
		text = adParts.ReplaceAllString(text, " ")
	}
	return strings.Trim(spaces.ReplaceAllString(text, " "), " _-—~")
}

var ending = regexp.MustCompile(`(?i)\.(?:mp3|flac|ape|wav|wma|m4a|aac|ogg|dsf|dff)$`) // "晴天.flac.mp3"

// tidyName also takes off what file names carry in front and at the end.
func tidyName(text string) string {
	text = quality.ReplaceAllString(ending.ReplaceAllString(tidyText(text), ""), "")
	text = copied.ReplaceAllString(text, "")
	if rest := number.ReplaceAllString(text, ""); strings.IndexFunc(rest, unicode.IsLetter) == 0 || rest != text && strings.HasPrefix(rest, "(") {
		text = rest
	}
	return strings.Trim(text, " _-—~.")
}

// --- artists

var simplePairs = []string{"倫", "伦", "鄧", "邓", "麗", "丽", "張", "张", "學", "学", "劉", "刘", "陳", "陈", "許", "许",
	"楊", "杨", "羅", "罗", "鄭", "郑", "葉", "叶", "蕭", "萧", "譚", "谭", "詠", "咏", "齊", "齐", "費", "费", "韓", "韩", "紅", "红",
	"雲", "云", "龍", "龙", "飛", "飞", "鳳", "凤", "蘭", "兰", "靜", "静", "偉", "伟", "強", "强", "國", "国", "榮", "荣", "華", "华",
	"傑", "杰", "聖", "圣", "樂", "乐", "團", "团", "蘇", "苏", "鈴", "铃", "儀", "仪", "寧", "宁", "歡", "欢", "馮", "冯", "趙", "赵",
	"孫", "孙", "呂", "吕", "黃", "黄", "萬", "万", "閻", "阎", "顧", "顾", "維", "维", "貝", "贝", "兒", "儿", "愛", "爱", "夢", "梦",
	"戀", "恋", "聲", "声", "風", "风", "語", "语", "蔣", "蒋", "鄺", "邝", "盧", "卢", "關", "关", "衛", "卫", "艷", "艳", "豔", "艳",
	"慶", "庆", "憶", "忆", "蓮", "莲", "賢", "贤", "鴻", "鸿", "鍾", "钟", "鎮", "镇", "濤", "涛", "嘩", "哗", "嬅", "嬅", "瑋", "玮",
	"諾", "诺", "藍", "蓝", "藝", "艺", "張", "张", "倩", "倩", "穎", "颖", "韻", "韵", "鵬", "鹏", "輝", "辉", "開", "开", "東", "东"}

var simple = strings.NewReplacer(simplePairs...)

// keyOf is the same for different spellings of one name.
func keyOf(name string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '+' {
			return unicode.ToLower(r)
		}
		return -1
	}, simple.Replace(name))
}

type singer struct{ name, language, style string }

//go:embed artists.txt
var artistList string

var singers = func() map[string]singer {
	list := map[string]singer{}
	for _, line := range strings.Split(artistList, "\n") {
		fields := strings.SplitN(strings.TrimSpace(line), "|", 3)
		if len(fields) < 3 || strings.HasPrefix(line, "#") {
			continue
		}
		for _, names := range strings.Split(fields[2], ",") {
			spellings := strings.Split(names, "=")
			for _, spelling := range spellings {
				if key := keyOf(spelling); key != "" {
					if _, ok := list[key]; !ok {
						list[key] = singer{spellings[0], fields[0], fields[1]}
					}
				}
			}
		}
	}
	return list
}()

var together = regexp.MustCompile(`(?i)\s*(?:[&＆、,，;；/+×]|\bfeat\.?\s|\bft\.?\s|\bvs\.?\s)\s*`)

// persons divides "费玉清&周深". Western bands may have these signs in their name.
func persons(text string) []string {
	if _, whole := singers[keyOf(text)]; whole || !hasHan(text) && !regexp.MustCompile(`(?i)\bfe?a?t\.?\s`).MatchString(text) {
		return []string{strings.TrimSpace(text)}
	}
	var list []string
	for _, name := range together.Split(text, -1) {
		if name = strings.Trim(name, " ()（）"); name != "" {
			list = append(list, name)
		}
	}
	return list
}

// --- parts of a file name

func isDash(r rune) bool { return strings.ContainsRune("-－–—", r) }

// split divides "歌名-歌手". A dash inside a Western name (A-Lin) only counts when
// there is no other.
func split(text string) []string {
	letters := []rune(text)
	ascii := func(i int) bool {
		return i >= 0 && i < len(letters) && letters[i] < 128 && (unicode.IsLetter(letters[i]) || unicode.IsDigit(letters[i]))
	}
	cut := func(sure bool) []string {
		var parts []string
		start, depth := 0, 0
		for i := 0; i < len(letters); i++ {
			switch {
			case strings.ContainsRune("(（[【《", letters[i]):
				depth++
			case strings.ContainsRune(")）]】》", letters[i]):
				depth--
			case depth <= 0 && isDash(letters[i]):
				end := i
				for i+1 < len(letters) && isDash(letters[i+1]) {
					i++
				}
				if sure && ascii(end-1) && ascii(i+1) {
					continue
				}
				parts = append(parts, string(letters[start:end]))
				start = i + 1
			}
		}
		parts = append(parts, string(letters[start:]))
		var filled []string
		for _, item := range parts {
			if item = strings.Trim(item, " _."); item != "" {
				filled = append(filled, item)
			}
		}
		return filled
	}
	parts := cut(true)
	if len(parts) < 2 {
		if parts = cut(false); len(parts) > 2 {
			return []string{text}
		}
	}
	if len(parts) < 2 && strings.Count(text, "_") == 1 {
		if sides := strings.Split(text, "_"); keyOf(sides[0]) != "" && keyOf(sides[1]) != "" {
			return []string{strings.TrimSpace(sides[0]), strings.TrimSpace(sides[1])}
		}
	}
	return parts
}
