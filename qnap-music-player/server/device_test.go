package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// The apps sort songs on the device by themselves, with web/tidy.js. It needs the
// same list of singers: "UPDATE=1 go test -run DeviceSingers ." writes it.
func TestDeviceSingers(t *testing.T) {
	quote := func(text string) string {
		return strings.NewReplacer("\\", "\\\\", "`", "\\`", "$", "\\$").Replace(text)
	}
	want := "// Made from server/artists.txt and names.go by server/device_test.go.\n" +
		"export const SIMPLE = [..." + fmt.Sprintf("%q", strings.Join(simplePairs, "")) + "];\n" +
		"export const SINGERS = `" + quote(strings.TrimSpace(artistList)) + "\n`;\n"
	file := "../web/artists.js"
	if os.Getenv("UPDATE") != "" {
		if err := os.WriteFile(file, []byte(want), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if have, _ := os.ReadFile(file); string(have) != want {
		t.Fatal("web/artists.js is old: UPDATE=1 go test -run DeviceSingers .")
	}
}

// Both sets of rules get the same songs and must say the same.
func TestDeviceRules(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("needs node")
	}
	songs := deviceSongs()
	edits := map[string]edit{"e1": {Title: "新名字", Artist: "甲&乙", Style: "民谣"}, artistMark + keyOf("某个新人"): {Style: "国风", Language: "粤语"}}
	type plain struct {
		rawSong
		Root string `json:"root"`
	}
	list := make([]plain, len(songs))
	for i, song := range songs {
		list[i] = plain{song, song.LibraryPath}
	}
	in, _ := json.Marshal(map[string]any{"songs": list, "edits": edits})
	script := `import { tidyAll, markCopies } from "` + must(filepath.Abs("../web/tidy.js")) + `";
process.stdin.setEncoding("utf8"); let text = ""; for await (const part of process.stdin) text += part;
const { songs, edits } = JSON.parse(text);
const found = tidyAll(songs, edits);
const all = songs.map((song) => ({ ...found.get(song.id), id: song.id, duration: song.duration, suffix: song.suffix, bitRate: song.bitRate, told: [song.artist, song.album, song.genre, song.year].filter(Boolean).length }));
markCopies(all);
console.log(JSON.stringify(all));`
	run := exec.Command(node, "--input-type=module", "-e", script)
	run.Stdin = strings.NewReader(string(in))
	run.Stderr = os.Stderr
	out, err := run.Output()
	if err != nil {
		t.Fatal(err)
	}
	var theirs []struct {
		facts
		ID string `json:"id"`
	}
	if err := json.Unmarshal(out, &theirs); err != nil {
		t.Fatal(err)
	}
	ours, _ := tidyAll(songs, edits, learned{})
	wrong := 0
	for i, one := range theirs {
		want := ours[one.ID]
		want.Better = ""
		if len(want.Artists) == 0 {
			want.Artists = nil
		}
		got := one.facts
		if len(got.Artists) == 0 {
			got.Artists = nil
		}
		if len(got.Scenes) == 0 {
			got.Scenes = nil
		}
		if !reflect.DeepEqual(got, want) {
			if wrong++; wrong <= 12 {
				t.Errorf("%+v\n  device %+v\n  server %+v", songs[i], got, want)
			}
		}
	}
	t.Logf("%d songs, %d different", len(songs), wrong)
}

func must(text string, err error) string {
	if err != nil {
		panic(err)
	}
	return text
}

// Every way of writing names, with known and unknown singers, in many folders.
func deviceSongs() []rawSong {
	var songs []rawSong
	add := func(song rawSong) {
		song.ID = fmt.Sprintf("s%d", len(songs))
		if song.LibraryPath == "" {
			song.LibraryPath = "/music"
		}
		songs = append(songs, song)
	}
	titles := []string{"晴天", "体面", "海闊天空", "Hello", "第十二回 大闹天宫", "爱若琉璃 (《琉璃》电视剧插曲)", "月亮代表我的心(Live)", "7-Eleven", "さくら", "사랑", "喺度等你",
		"告白气球 DJ版", "梦中的婚礼 钢琴曲", "爱你 伴奏", "晚安曲", "Track 03", "È«µ¯µçÒô", "Don't Stop", "爱 - 恨 - 情", "1874", "串烧 2014", "Élan", "[Hi-Res]夜曲[flac]", "小苹果_www.abc.com", "知足(无损音质)"}
	artists := []string{"周杰伦", "費玉清&周深", "某个新人", "A-Lin", "G.E.M.邓紫棋", "Radiohead", "Simon & Garfunkel", "BEYOND", "群星", "", "久石譲", "IU", "张三;李四", "半吨兄弟", "Unknown Artist", "理查德·克莱德曼", "Someone feat. Other", "www.djkk.com"}
	forms := []string{"%[1]s-%[2]s", "%[2]s-%[1]s", "%[2]s - %[1]s", "012.%[1]s-%[2]s", "%[2]s %[1]s", "%[1]s_%[2]s", "%[2]s-专辑名-%[1]s", "%[1]s--%[2]s_1", "(03) %[1]s", "%[1]s-%[2]s_客服V_yxgpds", "%[2]s《%[1]s》", "%[1]s (2)", "%[1]s [320k]-%[2]s"}
	folders := []string{"车载", "华语/流行/经典老歌", "古典/钢琴", "DJ舞曲", "有声小说/西游记", "", "A/B", "粤语歌", "怀旧", "Rock"}
	genres := []string{"", "Pop", "Alternative Rock", "民谣", "Hip-Hop", "QQ:909780808", "Soundtrack", "Other"}
	years := []int{0, 1985, 2016, 3000}
	lengths := []float64{200, 20, 700, 1500}
	n := 0
	for i, title := range titles {
		for j, artist := range artists {
			for k, form := range forms {
				if n++; n%3 == 0 {
					continue
				}
				folder := folders[(i*3+k+j/4)%len(folders)]
				file := fmt.Sprintf(form, title, artist)
				song := rawSong{Title: file, Path: strings.TrimPrefix(folder+"/"+strings.ReplaceAll(file, "/", "_")+".mp3", "/"), Suffix: "mp3", BitRate: 128 + 64*(n%4),
					Genre: genres[(i+j*k)%len(genres)], Year: years[(i+k)%4], Duration: lengths[max(0, n%13-9)]}
				switch k % 4 {
				case 1: // with tags
					song.Title, song.Artist, song.Album = title, artist, []string{"", "Unknown Album", "精选 www.abc.com", "Night"}[j%4]
				case 2:
					song.Artist = "[Unknown Artist]"
				}
				if n%7 == 0 {
					song.Suffix, song.BitRate = "flac", 900
				}
				add(song)
			}
		}
	}
	add(rawSong{Title: "x", Path: "a/x.mp3", Duration: 200})
	songs[len(songs)-1].ID = "e1"
	return songs
}
