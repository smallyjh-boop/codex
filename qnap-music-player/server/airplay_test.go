package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/cipher"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/textproto"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/chacha20poly1305"
)

// loudspeaker is the other end of AirPlay: old, or new with pairing.
type loudspeaker struct {
	two  bool
	door net.Listener

	mu      sync.Mutex
	asked   []string
	sound   map[uint32][]byte // by its time
	volume  string
	sealed  int
	resent  int
	clock   bool
	problem string
	aead    cipher.AEAD
	news    bool
}

func newLoudspeaker(t *testing.T, two bool) *loudspeaker {
	door, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { door.Close() })
	l := &loudspeaker{two: two, door: door, sound: map[uint32][]byte{}}
	go func() {
		for {
			conn, err := door.Accept()
			if err != nil {
				return
			}
			go l.serve(conn)
		}
	}()
	return l
}

func (l *loudspeaker) wrong(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.problem == "" {
		l.problem = fmt.Sprintf(format, args...)
	}
}

func (l *loudspeaker) serve(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	own := func() *net.UDPConn {
		socket, _ := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		return socket
	}
	data, control, timing := own(), own(), own()
	defer data.Close()
	defer control.Close()
	defer timing.Close()
	theirs := make(chan [2]int, 1) // control, timing
	go l.hear(data, control, timing, theirs)
	number := func(raw []byte) *big.Int { return new(big.Int).SetBytes(raw) }
	five, salt := big.NewInt(5), bytes.Repeat([]byte{7}, 16)
	x := number(hashOf(salt, hashOf([]byte("Pair-Setup:3939"))))
	verifier := new(big.Int).Exp(five, x, srpPrime)
	secret := number(bytes.Repeat([]byte{9}, 32))
	public := new(big.Int).Exp(five, secret, srpPrime)
	public.Add(public, new(big.Int).Mul(number(hashOf(wide(srpPrime), wide(five))), verifier)).Mod(public, srpPrime)
	var clockPort int
	for {
		lines := textproto.NewReader(reader)
		first, err := lines.ReadLine()
		if err != nil {
			return
		}
		head, _ := lines.ReadMIMEHeader()
		size, _ := strconv.Atoi(head.Get("Content-Length"))
		body := make([]byte, size)
		if _, err := io.ReadFull(reader, body); err != nil {
			return
		}
		method, path := strings.Fields(first)[0], strings.Fields(first)[1]
		name := method
		if method == "POST" {
			name = path
		}
		l.mu.Lock()
		if name != "/feedback" {
			l.asked = append(l.asked, name)
		}
		l.mu.Unlock()
		code, extra, answer := 200, "", []byte(nil)
		var sealed net.Conn
		switch name {
		case "/pair-setup":
			tags := unpackTags(body)
			if tags[6][0] == 1 {
				if tags[19][0] != 16 || head.Get("X-Apple-HKP") != "4" {
					l.wrong("not transient")
				}
				answer = packTags(6, []byte{2}, 2, salt, 3, public.Bytes())
				break
			}
			a := number(tags[3])
			u := number(hashOf(wide(a), wide(public)))
			shared := new(big.Int).Exp(verifier, u, srpPrime)
			shared.Exp(shared.Mul(shared, a), secret, srpPrime)
			key := hashOf(shared.Bytes())
			mixed := hashOf(srpPrime.Bytes())
			for i, b := range hashOf([]byte{5}) {
				mixed[i] ^= b
			}
			if !bytes.Equal(tags[4], hashOf(mixed, hashOf([]byte("Pair-Setup")), salt, a.Bytes(), public.Bytes(), key)) {
				l.wrong("wrong proof")
			}
			answer = packTags(6, []byte{4}, 4, hashOf(a.Bytes(), tags[4], key))
			sealed, _ = (&airLine{shared: key}).sealed(conn, "Control-Salt", "Control-Read-Encryption-Key", "Control-Write-Encryption-Key")
			events, _ := net.Listen("tcp4", "127.0.0.1:0")
			defer events.Close()
			extraPort := events.Addr().(*net.TCPAddr).Port
			l.mu.Lock()
			l.sealed = extraPort
			l.mu.Unlock()
			go func() {
				line, err := events.Accept()
				if err != nil {
					return
				}
				defer line.Close()
				safe, _ := (&airLine{shared: key}).sealed(line, "Events-Salt", "Events-Write-Encryption-Key", "Events-Read-Encryption-Key")
				io.WriteString(safe, "POST /command RTSP/1.0\r\nCSeq: 3\r\nContent-Length: 2\r\n\r\nhi")
				if reply, err := readReply(bufio.NewReader(safe)); err == nil && reply.code == 200 && reply.head.Get("CSeq") == "3" {
					l.mu.Lock()
					l.news = true
					l.mu.Unlock()
				}
				time.Sleep(time.Minute)
			}()
		case "SETUP":
			if !l.two {
				for _, part := range strings.Split(head.Get("Transport"), ";") {
					if port, ok := strings.CutPrefix(part, "timing_port="); ok {
						clockPort, _ = strconv.Atoi(port)
					}
				}
				for _, part := range strings.Split(head.Get("Transport"), ";") {
					if port, ok := strings.CutPrefix(part, "control_port="); ok {
						back, _ := strconv.Atoi(port)
						theirs <- [2]int{back, clockPort}
					}
				}
				extra = fmt.Sprintf("Session: 1\r\nTransport: RTP/AVP/UDP;unicast;mode=record;server_port=%d;control_port=%d;timing_port=%d\r\n", portOf(data), portOf(control), portOf(timing))
				break
			}
			order, _ := unpackList(body).(map[string]any)
			streams, _ := order["streams"].([]any)
			if len(streams) == 0 {
				port, _ := order["timingPort"].(uint64)
				clockPort = int(port)
				answer = packList(map[string]any{"eventPort": l.sealed, "timingPort": portOf(timing)})
				break
			}
			stream := streams[0].(map[string]any)
			l.mu.Lock()
			l.aead, _ = chacha20poly1305.New(stream["shk"].([]byte))
			l.mu.Unlock()
			theirs <- [2]int{int(stream["controlPort"].(uint64)), clockPort}
			answer = packList(map[string]any{"streams": []any{map[string]any{"type": 96, "dataPort": portOf(data), "controlPort": portOf(control)}}})
		case "SET_PARAMETER":
			if text, ok := strings.CutPrefix(string(body), "volume: "); ok {
				l.mu.Lock()
				l.volume = strings.TrimSpace(text)
				l.mu.Unlock()
			}
		case "GET_PARAMETER":
			answer = []byte("volume: -15.000000\r\n")
		}
		fmt.Fprintf(conn, "RTSP/1.0 %d OK\r\nCSeq: %s\r\n%sContent-Length: %d\r\n\r\n%s", code, head.Get("CSeq"), extra, len(answer), answer)
		if sealed != nil {
			conn, reader = sealed, bufio.NewReader(sealed)
		}
	}
}

// hear takes the packets, loses one and asks for it again.
func (l *loudspeaker) hear(data, control, timing *net.UDPConn, theirs chan [2]int) {
	ports := <-theirs
	home := net.IPv4(127, 0, 0, 1)
	take := func(packet []byte) {
		at := binary.BigEndian.Uint32(packet[4:])
		sound := packet[12:]
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.aead != nil {
			end := len(sound) - 8
			plain, err := l.aead.Open(nil, append(make([]byte, 4), sound[end:]...), sound[:end], packet[4:12])
			if err != nil {
				l.problem = "cannot open a packet"
				return
			}
			sound = plain
		}
		bits, piece := new(big.Int).SetBytes(sound), make([]byte, airBytes)
		all := bits.Text(2)
		all = strings.Repeat("0", len(sound)*8-len(all)) + all
		if all[:23] != "00100000000000000000001" {
			l.problem = "not an open ALAC frame: " + all[:23]
			return
		}
		for i := range airFrames * 2 {
			value, _ := strconv.ParseUint(all[23+16*i:39+16*i], 2, 16)
			binary.LittleEndian.PutUint16(piece[2*i:], uint16(value))
		}
		l.sound[at] = piece
	}
	go func() {
		buffer := make([]byte, 3000)
		for {
			n, _, err := control.ReadFromUDP(buffer)
			if err != nil {
				return
			}
			if n > 16 && buffer[1] == 0xd6 {
				take(bytes.Clone(buffer[4:n]))
				l.mu.Lock()
				l.resent++
				l.mu.Unlock()
			}
		}
	}()
	go func() {
		buffer := make([]byte, 100)
		question := append([]byte{0x80, 0xd2, 0, 7, 0, 0, 0, 0}, make([]byte, 24)...)
		copy(question[24:], "sentthen")
		for range 3 {
			timing.WriteToUDP(question, &net.UDPAddr{IP: home, Port: ports[1]})
			for {
				n, _, err := timing.ReadFromUDP(buffer)
				if err != nil {
					return
				}
				if n == 32 && buffer[1] == 0xd3 {
					break
				}
			}
			now := time.Unix(int64(binary.BigEndian.Uint32(buffer[24:]))-0x83aa7e80, 0)
			l.mu.Lock()
			l.clock = string(buffer[8:16]) == "sentthen" && time.Since(now).Abs() < 5*time.Second
			l.mu.Unlock()
		}
	}()
	buffer := make([]byte, 3000)
	for count := 0; ; count++ {
		n, _, err := data.ReadFromUDP(buffer)
		if err != nil {
			return
		}
		if count == 20 {
			control.WriteToUDP([]byte{0x80, 0xd5, 0, 1, buffer[2], buffer[3], 0, 1}, &net.UDPAddr{IP: home, Port: ports[0]})
			continue
		}
		take(bytes.Clone(buffer[:n]))
	}
}

func TestAirPlay(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	castOwn = true
	file := filepath.Join(t.TempDir(), "noise.flac")
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anoisesrc=r=44100:a=0.5:d=3:s=5,aformat=s16:channel_layouts=stereo", file).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	whole, err := exec.Command("ffmpeg", "-v", "error", "-i", file, "-f", "s16le", "-").Output()
	if err != nil {
		t.Fatal(err)
	}
	for name, two := range map[string]bool{"old": false, "new": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx, there := context.Background(), newLoudspeaker(t, two)
			it := newAir(screen{Name: "客厅音箱", Location: airPrefix + there.door.Addr().String(), Air: &airAbout{Two: two, Tells: "0,2"}})
			it.song = airSong{piece: cut{audio: file}, title: "一", length: 3}
			tell := func(action string, args ...string) map[string]string {
				t.Helper()
				got, err := it.answer(ctx, action, args...)
				if err != nil {
					t.Fatal(action, err)
				}
				return got
			}
			if got := tell("GetVolume"); got["CurrentVolume"] != "50" {
				t.Error(got)
			}
			tell("SetAVTransportURI")
			tell("Play")
			tell("SetVolume", "DesiredVolume", "20")
			for range 100 {
				if tell("GetTransportInfo")["CurrentTransportState"] == "STOPPED" {
					break
				}
				time.Sleep(50 * time.Millisecond)
			}
			time.Sleep(200 * time.Millisecond)
			there.mu.Lock()
			if there.problem != "" || there.resent != 1 || !there.clock || there.volume != "-24.000000" || two && !there.news {
				t.Error("problem:", there.problem, "resent", there.resent, "clock", there.clock, "volume", there.volume, "news", there.news, there.asked)
			}
			var heard []byte
			first := it.sound.first
			for at := first; there.sound[at] != nil && len(heard) < len(whole); at += airFrames {
				heard = append(heard, there.sound[at]...)
			}
			there.mu.Unlock()
			if len(heard) < len(whole) || !bytes.Equal(heard[:len(whole)], whole) {
				t.Error("not the same sound", len(heard), len(whole))
			}

			tell("SetAVTransportURI")
			tell("Seek", "Target", "0:00:01")
			tell("Play")
			tell("Pause")
			if state := tell("GetTransportInfo"); state["CurrentTransportState"] != "PAUSED_PLAYBACK" {
				t.Error(state)
			}
			if at := fromClock(tell("GetPositionInfo")["RelTime"]); at < 1 || at > 1.5 {
				t.Error("place", at)
			}
			it.close()
			time.Sleep(50 * time.Millisecond)
			there.mu.Lock()
			defer there.mu.Unlock()
			if last := there.asked[len(there.asked)-1]; last != "TEARDOWN" {
				t.Error(there.asked)
			}
		})
	}
	locked := newAir(screen{Name: "卧室", Location: airPrefix + "127.0.0.1:9", Air: &airAbout{Locked: true}})
	if _, err := locked.answer(context.Background(), "Play"); err == nil || !strings.Contains(err.Error(), "密码") {
		t.Error(err)
	}
}

func TestAirPlayFound(t *testing.T) {
	name := func(parts ...string) (raw []byte) {
		for _, part := range parts {
			raw = append(append(raw, byte(len(part))), part...)
		}
		return append(raw, 0)
	}
	record := func(owner []byte, kind byte, data []byte) []byte {
		raw := append(bytes.Clone(owner), 0, kind, 0, 1, 0, 0, 0, 9)
		return append(binary.BigEndian.AppendUint16(raw, uint16(len(data))), data...)
	}
	service, own := name("_raop", "_tcp", "local"), name("AABBCCDDEEFF@客厅.音箱", "_raop", "_tcp", "local")
	text := bytes.TrimSuffix(name("am=AudioAccessory5,1", "ft=0x4A7FCA00,0xBC354BD0", "md=0,1,2", "sf=0x4"), []byte{0})
	packet := append([]byte{0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 2}, record(service, 12, own)...)
	packet = append(packet, record(own, 33, append([]byte{0, 0, 0, 0, 0x1b, 0x58}, name("x", "local")...))...)
	packet = append(packet, record(own, 16, text)...)
	want := screen{ID: "airplay:aabbccddeeff", Name: "客厅.音箱", Model: "AirPlay", Location: "airplay:192.168.1.7:7000", Play: "airplay", Volume: "airplay", Manager: "airplay",
		Air: &airAbout{Two: true, Tells: "0,1,2", Model: "AudioAccessory5,1"}}
	if got, open := airAnswers("192.168.1.7", [][]byte{packet}); len(got) != 1 || !reflect.DeepEqual(got[0], want) || len(open) > 0 {
		t.Errorf("%+v %v", got, open)
	}
	castWas := castLook
	castLook = 100 * time.Millisecond
	defer func() { castLook = castWas }()
	raw := base64.RawURLEncoding.EncodeToString(packet)
	found := callAir(context.Background(), nil, []string{"mdns|192.168.1.7|" + raw, "mdns|8.8.8.8|" + raw, "mdns|192.168.1.8|!!"})
	hosts := 0
	for _, one := range found {
		if one.ID == want.ID {
			hosts++
		}
	}
	if hosts != 1 {
		t.Error(found)
	}
	for end := range packet { // cut off anywhere
		airAnswers("192.168.1.7", [][]byte{packet[:end]})
	}
	list := packList(map[string]any{"a": []any{1, 70000, uint64(1) << 40, true}, "b": bytes.Repeat([]byte{3}, 300)})
	if got := unpackList(list); !reflect.DeepEqual(got, map[string]any{"a": []any{uint64(1), uint64(70000), uint64(1) << 40, true}, "b": bytes.Repeat([]byte{3}, 300)}) {
		t.Error(got)
	}
	for end := range list {
		unpackList(list[:end])
		broken := bytes.Clone(list)
		broken[end] ^= 0xff
		unpackList(broken)
	}
}
