package main

import (
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
)

const sheet = "REM DATE 1996\r\nREM GENRE \"流行\"\r\nPERFORMER \"歌手甲\"\r\nTITLE \"整轨 \"\"专辑\"\r\nFILE \"CD Image.wav\" WAVE\r\n" +
	"  TRACK 01 AUDIO\r\n    TITLE \"第一首\"\r\n    INDEX 01 00:00:00\r\n" +
	"  TRACK 02 AUDIO\r\n    TITLE \"第二首\"\r\n    PERFORMER \"歌手乙\"\r\n    INDEX 00 03:58:00\r\n    INDEX 01 04:00:30\r\n"

func TestCueInChineseEncoding(t *testing.T) {
	raw, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(sheet))
	if err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string][]byte{"gbk": raw, "utf-8": []byte("\ufeff" + sheet)} {
		c := parseCue(text)
		if !c.usable() || c.artist != "歌手甲" || c.date != "1996" || c.genre != "流行" || c.files[0] != "CD Image.wav" {
			t.Fatalf("%s: %+v", name, c)
		}
		if c.tracks[1].title != "第二首" || c.tracks[1].artist != "歌手乙" || c.tracks[1].start != 240.4 {
			t.Fatalf("%s: %+v", name, c.tracks)
		}
	}
}

func TestSheetsLeftAlone(t *testing.T) {
	for name, text := range map[string]string{
		"separate files": "FILE \"1.wav\" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nFILE \"2.wav\" WAVE\nTRACK 02 AUDIO\nINDEX 01 00:00:00",
		"one song":       "FILE \"1.wav\" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00",
		"no times":       "FILE \"1.wav\" WAVE\nTRACK 01 AUDIO\nTRACK 02 AUDIO",
		"empty":          "",
	} {
		if parseCue([]byte(text)).usable() {
			t.Error(name)
		}
	}
}
