package main

import (
	"bytes"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
)

type cueTrack struct {
	number        int
	title, artist string
	start         float64 // seconds
}

type cueSheet struct {
	title, artist, date, genre, disc string
	files                            []string
	tracks                           []cueTrack
}

// decodeText reads UTF-8, UTF-16 with a mark, or else Chinese GB18030/GBK.
func decodeText(raw []byte) string {
	if bytes.HasPrefix(raw, []byte{0xff, 0xfe}) || bytes.HasPrefix(raw, []byte{0xfe, 0xff}) {
		if text, err := unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewDecoder().Bytes(raw); err == nil {
			return string(text)
		}
	}
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	if utf8.Valid(raw) {
		return string(raw)
	}
	text, _ := simplifiedchinese.GB18030.NewDecoder().Bytes(raw)
	return string(text)
}

func unquote(text string) string {
	text = strings.TrimSpace(text)
	if strings.HasPrefix(text, `"`) {
		if end := strings.LastIndex(text, `"`); end > 0 {
			return strings.TrimSpace(text[1:end])
		}
	}
	return strings.Trim(text, `"`)
}

func cueTime(text string) (float64, bool) {
	parts := strings.Split(strings.TrimSpace(text), ":")
	if len(parts) != 3 {
		return 0, false
	}
	var n [3]int
	for i, part := range parts {
		value, err := strconv.Atoi(part)
		if err != nil || value < 0 {
			return 0, false
		}
		n[i] = value
	}
	return float64(n[0]*60+n[1]) + float64(n[2])/75, true
}

func parseCue(raw []byte) cueSheet {
	var sheet cueSheet
	var track *cueTrack
	for _, line := range strings.FieldsFunc(decodeText(raw), func(r rune) bool { return r == '\n' || r == '\r' }) {
		word, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
		rest = strings.TrimSpace(rest)
		switch strings.ToUpper(word) {
		case "REM":
			key, value, _ := strings.Cut(rest, " ")
			switch strings.ToUpper(key) {
			case "DATE":
				sheet.date = unquote(value)
			case "GENRE":
				sheet.genre = unquote(value)
			case "DISCNUMBER":
				sheet.disc = unquote(value)
			}
		case "FILE":
			if at := strings.LastIndex(rest, " "); at > 0 && !strings.HasSuffix(rest, `"`) {
				rest = rest[:at] // the type, such as WAVE
			}
			sheet.files = append(sheet.files, unquote(rest))
		case "TITLE":
			if track != nil {
				track.title = unquote(rest)
			} else {
				sheet.title = unquote(rest)
			}
		case "PERFORMER":
			if track != nil {
				track.artist = unquote(rest)
			} else {
				sheet.artist = unquote(rest)
			}
		case "TRACK":
			number, kind, _ := strings.Cut(rest, " ")
			n, err := strconv.Atoi(number)
			track = nil
			if err == nil && strings.EqualFold(strings.TrimSpace(kind), "AUDIO") {
				sheet.tracks = append(sheet.tracks, cueTrack{number: n, start: -1})
				track = &sheet.tracks[len(sheet.tracks)-1]
			}
		case "INDEX":
			number, at, _ := strings.Cut(rest, " ")
			if n, err := strconv.Atoi(number); track != nil && err == nil && n == 1 {
				if seconds, ok := cueTime(at); ok {
					track.start = seconds
				}
			}
		}
	}
	return sheet
}

// usable: one file, two songs or more, in order.
func (c cueSheet) usable() bool {
	if len(c.files) != 1 || len(c.tracks) < 2 {
		return false
	}
	last := -1.0
	for _, track := range c.tracks {
		if track.start <= last {
			return false
		}
		last = track.start
	}
	return true
}
