package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func one(t *testing.T, songs []rawSong, id string) facts {
	t.Helper()
	found, _ := tidyAll(songs, nil, learned{})
	return found[id]
}

func untagged(names ...string) []rawSong {
	var list []rawSong
	for _, name := range names {
		list = append(list, rawSong{ID: name, Title: name, Artist: "[Unknown Artist]", Album: "[Unknown Album]", Path: "车载/" + name + ".mp3", LibraryPath: "/music", Duration: 200})
	}
	return list
}

// Names as they are on the first NAS this ran on.
func TestFileNames(t *testing.T) {
	songs := untagged("美错-周深_客服V_yxgpds", "东游-周深_客服V_yxgpds", "体面-于文文", "这世界那么多人-莫文蔚", "010.你的答案-阿冗",
		"050.西海情歌-刀郎", "018.点歌的人-海来阿木", "南屏晚钟(Live)-费玉清&周深_客服V_yxgpds", "011.病变--鞠文娴", "029.从彼此世界经过-季彦霖",
		"秒针-李克勤&王赫野", "爱若琉璃 (《琉璃美人煞》电视剧插曲)-周深_客服V_yxgpds", "来迟-戴羽彤_1", "泡沫-G.E.M.邓紫棋", "044.半壶纱-刘珂矣",
		"012.没人知道的歌-某个新人", "A-Lin-给我一个理由忘记", "周杰伦-范特西-爱在西元前")
	found, result := tidyAll(songs, nil, learned{})
	for id, want := range map[string]string{
		"美错-周深_客服V_yxgpds": "美错|周深|华语|流行", "010.你的答案-阿冗": "你的答案|阿冗|华语|流行", "050.西海情歌-刀郎": "西海情歌|刀郎|华语|民歌草原",
		"南屏晚钟(Live)-费玉清&周深_客服V_yxgpds": "南屏晚钟(Live)|费玉清 周深|华语|流行", "011.病变--鞠文娴": "病变|鞠文娴|华语|流行",
		"爱若琉璃 (《琉璃美人煞》电视剧插曲)-周深_客服V_yxgpds": "爱若琉璃 (《琉璃美人煞》电视剧插曲)|周深|华语|影视",
		"来迟-戴羽彤_1": "来迟|戴羽彤|华语|流行", "泡沫-G.E.M.邓紫棋": "泡沫|邓紫棋|华语|流行",
		"012.没人知道的歌-某个新人": "没人知道的歌|某个新人|华语|", "A-Lin-给我一个理由忘记": "给我一个理由忘记|黄丽玲|华语|流行",
		"周杰伦-范特西-爱在西元前": "爱在西元前|周杰伦|华语|流行",
	} {
		got := found[id]
		if text := strings.Join([]string{got.Title, strings.Join(got.Artists, " "), got.Language, got.Style}, "|"); text != want {
			t.Errorf("%s: %s, want %s", id, text, want)
		}
	}
	if result.Named != len(songs) || result.Nameless != 0 {
		t.Errorf("%+v", result)
	}
}

func TestKeepsGoodTags(t *testing.T) {
	songs := []rawSong{
		{ID: "a", Title: "Karma Police", Artist: "Radiohead", Album: "OK Computer", Genre: "Alternative Rock", Year: 1997, Path: "x/03 Karma Police.flac", Duration: 260},
		{ID: "b", Title: "Mrs. Robinson", Artist: "Simon & Garfunkel", Path: "y/a.mp3", Duration: 240},
		{ID: "c", Title: "7-Eleven", Artist: "Someone", Path: "y/b.mp3", Duration: 240},
		{ID: "d", Title: "È«µ¯µçÒô2014-ÃÀÊ½ºäÕ¨Íê±¬ÒôÏì-DJ°¢ÌÍ", Artist: "www.djkk.com", Genre: "QQ:909780808", Path: "DJ/z.mp3", Duration: 3417},
		{ID: "e", Title: "第一集", Artist: "单田芳", Genre: "ÓÐÉùÌýÊé°É www.Ysts8.com", Path: "评书/1.mp3", Duration: 1500},
		{ID: "f", Title: "海阔天空", Artist: "BEYOND", Path: "y/c.mp3", Duration: 320, BitRate: 128, Suffix: "mp3"},
		{ID: "g", Title: "海闊天空", Artist: "Beyond", Path: "y/d.flac", Duration: 321, BitRate: 900, Suffix: "flac"},
		{ID: "h", Title: "1874", Artist: "陳奕迅", Path: "y/e.mp3", Duration: 240},
		{ID: "i", Title: "周杰伦 - 晴天", Artist: "周杰伦", Genre: "Chinese Pop", Path: "y/f.mp3", Duration: 240},
	}
	found, _ := tidyAll(songs, map[string]edit{"i": {Style: "摇滚"}}, learned{})
	for id, want := range map[string]string{
		"a": "Karma Police|Radiohead|英语|摇滚||false", "b": "Mrs. Robinson|Simon & Garfunkel|英语|民谣||false", "c": "7-Eleven|Someone|英语|||false",
		"d": "全弹电音2014-美式轰炸完爆音响-DJ阿掏||华语|电子舞曲|串烧|false", "e": "第一集|单田芳|华语||串烧|false",
		"f": "海阔天空|Beyond|粤语|摇滚||false", "h": "1874|陈奕迅|华语|流行||false", "i": "晴天|周杰伦|华语|摇滚||false",
	} {
		got := found[id]
		if text := fmt.Sprintf("%s|%s|%s|%s|%s|%v", got.Title, strings.Join(got.Artists, " "), got.Language, got.Style, got.Kind, got.Double); text != want {
			t.Errorf("%s: %s, want %s", id, text, want)
		}
	}
}

func TestDoublesAndSpeed(t *testing.T) {
	songs := []rawSong{
		{ID: "a", Title: "海阔天空", Artist: "BEYOND", Duration: 320, BitRate: 128, Suffix: "mp3"},
		{ID: "b", Title: "海阔天空", Artist: "Beyond", Duration: 321, BitRate: 900, Suffix: "flac"},
		{ID: "c", Title: "海阔天空(Live)", Artist: "Beyond", Duration: 321, Suffix: "mp3"},
		{ID: "d", Title: "海阔天空", Artist: "信乐团", Duration: 321, Suffix: "mp3"},
	}
	found, _ := tidyAll(songs, nil, learned{})
	if !found["a"].Twin || found["b"].Double || found["c"].Double || found["d"].Double {
		t.Errorf("%+v", found)
	}
	var many []rawSong
	for i := range 50_000 {
		many = append(many, rawSong{ID: fmt.Sprint(i), Title: fmt.Sprintf("%03d.歌%d-歌手%d", i%1000, i, i%900), Artist: "[Unknown Artist]", Path: fmt.Sprintf("d%d/x%d.mp3", i%500, i), Duration: 200})
	}
	start := time.Now()
	_, result := tidyAll(many, nil, learned{})
	t.Logf("50,000 songs in %v: %+v", time.Since(start), result)
	if result.Named < 49_000 {
		t.Errorf("%+v", result)
	}
}

func TestCopies(t *testing.T) {
	copy := func(id, suffix string, rate int) rawSong {
		return rawSong{ID: id, Title: "海阔天空", Artist: "Beyond", Suffix: suffix, BitRate: rate, Duration: 320, Size: 1000}
	}
	songs := []rawSong{copy("a", "mp3", 128), copy("b", "flac", 900), copy("c", "mp3", 320), copy("d", "ape", 800), copy("e", "m4a", 256)}
	facts, report := tidyAll(songs, nil, learned{})
	got := ""
	for _, song := range songs {
		one := facts[song.ID]
		switch {
		case one.Double:
			got += song.ID + "=" + one.Better + " "
		case one.Twin:
			got += song.ID + "+ "
		default:
			got += song.ID + " "
		}
	}
	if got != "a=c b c+ d=b e=c " || report.Spare != 3000 || report.Twins != 1 || report.Lossless != 2 {
		t.Errorf("%s %+v", got, report)
	}
}

func TestJunkInTitles(t *testing.T) {
	for title, want := range map[string]string{"成都【无损音质】": "成都", "晴天 (官方完整版)": "晴天", "演员(Official Music Video)": "演员", "后来 (Live)": "后来 (Live)", "03. 小幸运 [320k]": "小幸运", "体面(DJ版)": "体面(DJ版)"} {
		facts, _ := tidyAll([]rawSong{{ID: "x", Title: title, Artist: "某人", Duration: 200}}, nil, learned{})
		if got := facts["x"].Title; got != want {
			t.Errorf("%s: %s, want %s", title, got, want)
		}
	}
}

// Songs that were taken for something else because of a word in their name or folder.
func TestSongsStaySongs(t *testing.T) {
	for i, c := range []struct {
		title, artist, album, genre, path string
		minutes                           float64
		want                              string // style|language|kind
	}{
		{"红豆", "王菲", "经典老歌 第3集", "", "老歌/第三集/a.mp3", 4, "流行|华语|"},
		{"Speechless", "某人", "", "", "x/a.mp3", 4, "|华语|"},
		{"小说", "某人", "", "", "小说歌/a.mp3", 4, "|华语|"},
		{"第一章", "某人", "", "", "有声音乐/a.mp3", 4, "|华语|"},
		{"后来", "刘若英", "", "", "卡拉OK金曲/a.mp3", 4, "流行|华语|"},
		{"后来(伴奏)", "刘若英", "", "", "x/a.mp3", 4, "流行|华语|伴奏"},
		{"后来", "刘若英", "", "", "伴奏/a.mp3", 4, "流行|华语|伴奏"},
		{"巴赫无伴奏大提琴组曲", "某人", "", "Classical", "x/a.mp3", 4, "古典轻音乐|纯音乐|"},
		{"第五交响曲", "某乐团", "", "", "古典/a.flac", 32, "古典轻音乐|纯音乐|"},
		{"蓝色多瑙河圆舞曲", "某乐团", "", "", "x/a.mp3", 9, "|华语|"},
		{"北京站到上海滩", "某人", "Entrance", "", "x/a.mp3", 4, "|华语|"},
		{"汽笛声", "某人", "", "", "x/a.mp3", 4, "|华语|"},
		{"成都", "某人", "", "", "吉他弹唱/a.mp3", 4, "民谣|华语|"},
		{"劲爆慢摇", "某人", "", "", "x/a.mp3", 40, "电子舞曲|华语|串烧"},
		{"x", "某人", "", "Alternative Rock", "x/a.mp3", 4, "摇滚|华语|"},
		{"x", "某人", "", "J-Pop", "x/a.mp3", 4, "流行|华语|"},
	} {
		found, _ := tidyAll([]rawSong{{ID: "x", Title: c.title, Artist: c.artist, Album: c.album, Genre: c.genre, Path: c.path, Duration: c.minutes * 60}}, nil, learned{})
		if one := found["x"]; one.Style+"|"+one.Language+"|"+one.Kind != c.want {
			t.Errorf("%d %s: %s|%s|%s, want %s", i, c.title, one.Style, one.Language, one.Kind, c.want)
		}
	}
}
