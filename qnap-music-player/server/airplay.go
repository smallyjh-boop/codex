package main

// Plays on AirPlay loudspeakers and televisions. It takes the same orders as a
// DLNA device (see cast.go), but here the NAS decodes the song and sends the
// sound itself: ALAC, 44.1 kHz, 16 bit, a packet every 8 milliseconds. AirPlay 1
// is open; AirPlay 2 wants the "transient" pairing that needs no code.
// What the protocol looks like was learned from pyatv (MIT) and shairport-sync.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net"
	"net/textproto"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/chacha20poly1305"
)

const (
	airRate    = 44100
	airFrames  = 352 // in a packet
	airBytes   = airFrames * 4
	airLatency = 66150 // frames from here to the ear
	airKept    = 1024  // packets, in case some get lost
	airTiming  = 18093 // the ports a device calls back on, if they are free
	airControl = 18094
	airRest    = 3 * time.Minute // paused for so long: hangs up, and calls again when it goes on
)

type airAbout struct {
	Two    bool   `json:"two,omitempty"`    // AirPlay 2
	Locked bool   `json:"locked,omitempty"` // wants a password
	Setup  bool   `json:"setup,omitempty"`  // AirPort Express
	Tells  string `json:"tells,omitempty"`  // what it shows: 0 text, 1 pictures, 2 progress
	Model  string `json:"model,omitempty"`
}

// airError ends it with something the owner can do about it.
type airError string

func (e airError) Error() string { return string(e) }

type airSong struct {
	piece                cut
	title, artist, album string
	length               float64
	cover                func(context.Context) []byte
}

// air is one device with what it plays.
type air struct {
	screen screen

	orders sync.Mutex // one after the other

	mu      sync.Mutex
	line    *airLine
	song    airSong
	sound   *airSound
	state   string
	resting time.Time
	place   float64 // where it goes on after a pause
	volume  float64 // in percent, -1 as long as it is not known
}

func newAir(to screen) *air { return &air{screen: to, state: "NO_MEDIA_PRESENT", volume: -1} }

// --- the sound of a song, decoded

type airSound struct {
	from    float64
	pieces  chan []byte
	stop    context.CancelFunc
	begun   bool
	ended   bool
	first   uint32 // the time on the line of its first frame
	frames  uint32 // sent
	waiting []byte
}

func openSound(piece cut, from float64) (*airSound, error) {
	ctx, stop := context.WithCancel(context.Background())
	args := []string{"-v", "error", "-nostdin"}
	if at := piece.start + from; at > 0 {
		args = append(args, "-ss", strconv.FormatFloat(at, 'f', 3, 64))
	}
	if piece.end > 0 {
		args = append(args, "-t", strconv.FormatFloat(math.Max(0.1, piece.end-piece.start-from), 'f', 3, 64))
	}
	args = append(append(args, inputOf(piece.audio)...), "-map", "0:a:0", "-af", "aresample,"+twoChannels+",aresample=44100:out_sample_fmt=s16:dither_method=triangular", "-c:a", "pcm_s16le", "-f", "s16le", "-")
	command := exec.CommandContext(ctx, "ffmpeg", args...)
	output, err := command.StdoutPipe()
	if err == nil {
		err = command.Start()
	}
	if err != nil {
		stop()
		return nil, err
	}
	sound := &airSound{from: from, pieces: make(chan []byte, 250), stop: stop}
	go func() {
		defer command.Wait()
		defer close(sound.pieces)
		for {
			piece := make([]byte, airBytes)
			n, err := io.ReadFull(output, piece)
			if n > 0 {
				select {
				case sound.pieces <- piece:
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	select {
	case piece, ok := <-sound.pieces:
		if !ok {
			stop()
			return nil, soapError{"704"}
		}
		sound.waiting = piece
	case <-time.After(20 * time.Second):
		stop()
		return nil, soapError{"704"}
	}
	return sound, nil
}

// next gives the sound for a packet; nil when there is none now.
func (s *airSound) next() []byte {
	if piece := s.waiting; piece != nil {
		s.waiting = nil
		return piece
	}
	select {
	case piece, ok := <-s.pieces:
		s.ended = s.ended || !ok
		return piece
	default:
		return nil
	}
}

// --- orders

func (a *air) answer(ctx context.Context, action string, args ...string) (map[string]string, error) {
	a.orders.Lock()
	defer a.orders.Unlock()
	value := func(name string) string {
		for i := 0; i+1 < len(args); i += 2 {
			if args[i] == name {
				return args[i+1]
			}
		}
		return ""
	}
	switch action {
	case "GetProtocolInfo":
		return map[string]string{"Sink": "http-get:*:audio/flac:*"}, nil
	case "SetAVTransportURI":
		a.mu.Lock()
		a.state, a.place = "STOPPED", 0
		a.mu.Unlock()
		return nil, nil
	case "Play":
		a.mu.Lock()
		playing := a.state == "PLAYING"
		a.mu.Unlock()
		if playing {
			return nil, nil
		}
		return nil, a.play(ctx)
	case "Pause", "Stop":
		a.halt(action == "Pause")
		return nil, nil
	case "Seek":
		a.mu.Lock()
		playing := a.state == "PLAYING"
		a.mu.Unlock()
		a.halt(true)
		a.mu.Lock()
		a.place = fromClock(value("Target"))
		a.mu.Unlock()
		if playing {
			return nil, a.play(ctx)
		}
		return nil, nil
	case "GetTransportInfo":
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.line != nil && a.line.broken() != nil {
			a.line = nil
			if a.state == "PLAYING" {
				a.drop()
				return nil, airError(a.screen.Name + " 断开了，可能在放别的")
			}
		}
		if a.state != "PLAYING" && a.line != nil && time.Since(a.resting) > airRest {
			go a.line.hangUp()
			a.line = nil
		}
		return map[string]string{"CurrentTransportState": a.state}, nil
	case "GetPositionInfo":
		a.mu.Lock()
		defer a.mu.Unlock()
		at := a.position()
		return map[string]string{"RelTime": fmt.Sprintf("0:00:%.3f", at), "TrackDuration": clock(a.song.length)}, nil
	case "GetVolume":
		if _, err := a.connect(ctx); err != nil {
			return nil, err
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		return map[string]string{"CurrentVolume": strconv.Itoa(int(math.Round(a.volume)))}, nil
	case "SetVolume":
		wanted, _ := strconv.ParseFloat(value("DesiredVolume"), 64)
		a.mu.Lock()
		a.volume = wanted
		line := a.line
		a.mu.Unlock()
		if line != nil {
			return nil, line.setVolume(wanted)
		}
		return nil, nil
	}
	return nil, soapError{"401"}
}

// position needs the lock.
func (a *air) position() float64 {
	if a.sound == nil || a.line == nil {
		return a.place
	}
	if !a.sound.begun {
		return a.sound.from
	}
	heard := int32(a.line.head() - airLatency - a.sound.first)
	return a.sound.from + float64(min(max(heard, 0), int32(a.sound.frames)))/airRate
}

// drop needs the lock.
func (a *air) drop() {
	if a.sound != nil {
		a.sound.stop()
		a.sound = nil
	}
	a.state, a.resting = "STOPPED", time.Now()
}

func (a *air) halt(pause bool) {
	a.mu.Lock()
	if a.sound == nil || a.sound.ended { // the end of a song is still on its way
		a.mu.Unlock()
		return
	}
	a.place = a.position()
	a.drop()
	if pause {
		a.state = "PAUSED_PLAYBACK"
	}
	line := a.line
	a.mu.Unlock()
	if line != nil {
		line.flush()
	}
}

func (a *air) play(ctx context.Context) error {
	line, err := a.connect(ctx)
	if err != nil {
		return err
	}
	a.mu.Lock()
	song, from := a.song, a.place
	a.mu.Unlock()
	sound, err := openSound(song.piece, from)
	if err != nil {
		return err
	}
	a.mu.Lock()
	if a.sound != nil {
		a.sound.stop()
	}
	a.sound, a.state = sound, "PLAYING"
	a.mu.Unlock()
	line.wake()
	go line.tell(song, from, a.screen.Air.Tells)
	return nil
}

// feed is what the line sends next, and whether it can rest.
func (a *air) feed(line *airLine, at uint32, quiet int) (piece []byte, rest bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.line != line {
		return nil, true
	}
	if sound := a.sound; sound != nil && !sound.ended {
		if piece = sound.next(); piece != nil {
			if !sound.begun {
				sound.begun, sound.first = true, at
			}
			sound.frames += airFrames
			return piece, false
		}
		if sound.ended {
			a.state, a.resting = "STOPPED", time.Now()
		} else if sound.begun {
			sound.first += airFrames // the disk was too slow
		}
		return nil, false
	}
	return nil, a.sound == nil || quiet > airLatency+airRate
}

func (a *air) connect(ctx context.Context) (*airLine, error) {
	a.mu.Lock()
	line, volume := a.line, a.volume
	a.mu.Unlock()
	if line != nil && line.broken() == nil {
		return line, nil
	}
	if a.screen.Air.Locked {
		return nil, airError(a.screen.Name + " 设了密码，请先在它的隔空播放设置里去掉密码")
	}
	var err error
	for range 6 { // the one before may still be hanging up
		if line, err = callAirDevice(ctx, a); !errors.Is(err, errAirBusy) {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if errors.Is(err, errAirBusy) {
		return nil, airError(a.screen.Name + " 正在放别人的歌")
	}
	if err != nil {
		return nil, err
	}
	if volume < 0 {
		if volume = line.readVolume(); volume < 0 {
			volume = 35 // rather too soft than too loud
		}
	}
	if err := line.setVolume(volume); err != nil {
		line.hangUp()
		return nil, err
	}
	a.mu.Lock()
	a.line, a.volume = line, volume
	a.mu.Unlock()
	go line.pump()
	go line.keepAlive()
	return line, nil
}

func (a *air) close() {
	a.mu.Lock()
	a.drop()
	line := a.line
	a.line = nil
	a.mu.Unlock()
	if line != nil {
		line.hangUp()
	}
}

// hint says what is wrong when a device plays and nobody hears it.
func (a *air) hint() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.state != "PLAYING" || a.line == nil || !a.line.unheard() {
		return ""
	}
	return "如果没有声音：" + a.screen.Name + " 连不回 NAS。请在 NAS 的容器设置里加两个 UDP 端口：18093 和 18094"
}

// --- the line to a device

type airLine struct {
	air  *air
	conn net.Conn
	two  bool

	asking  sync.Mutex
	reader  *bufio.Reader
	number  int
	session string // of AirPlay 1
	id      uint32
	own     string
	remote  string
	shared  []byte
	events  net.Conn

	data, control, timing *net.UDPConn
	dataTo, controlTo     *net.UDPAddr
	aead                  cipher.AEAD
	count                 uint64

	mu     sync.Mutex
	err    error
	done   chan struct{}
	awake  chan struct{}
	seq    uint16
	time   uint32
	kept   [airKept][]byte
	asked  int // for the time
	since  time.Time
	base   time.Time // when the frame "zero" was sent
	zero   uint32
	moving bool
}

var errAirBusy = errors.New("busy")

func (l *airLine) broken() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.err
}

func (l *airLine) unheard() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.asked == 0 && l.moving && time.Since(l.base) > 8*time.Second
}

func (l *airLine) fail(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.err != nil {
		return
	}
	l.err = err
	close(l.done)
	l.conn.Close()
	for _, socket := range []*net.UDPConn{l.data, l.control, l.timing} {
		if socket != nil {
			socket.Close()
		}
	}
	if l.events != nil {
		l.events.Close()
	}
}

func (l *airLine) hangUp() {
	if l.broken() == nil {
		if l.two {
			l.ask("TEARDOWN", "", nil, airListKind, packList(map[string]any{}))
		} else {
			l.ask("TEARDOWN", "", nil, "", nil)
		}
		l.fail(errors.New("over"))
	}
}

type airReply struct {
	code int
	head textproto.MIMEHeader
	body []byte
}

func readReply(from *bufio.Reader) (reply airReply, err error) {
	reader := textproto.NewReader(from)
	first, err := reader.ReadLine()
	if err != nil {
		return reply, err
	}
	parts := strings.Fields(first)
	if len(parts) < 2 {
		return reply, errors.New("no answer")
	}
	reply.code, _ = strconv.Atoi(parts[1])
	if reply.head, err = reader.ReadMIMEHeader(); err != nil {
		return reply, err
	}
	size, _ := strconv.Atoi(reply.head.Get("Content-Length"))
	if size < 0 || size > 4<<20 {
		return reply, errors.New("too long")
	}
	reply.body = make([]byte, size)
	_, err = io.ReadFull(from, reply.body)
	return reply, err
}

func (l *airLine) ask(method, path string, head map[string]string, kind string, body []byte) (airReply, error) {
	l.asking.Lock()
	defer l.asking.Unlock()
	if path == "" {
		path = fmt.Sprintf("rtsp://%s/%d", l.own, l.id)
	}
	var raw bytes.Buffer
	fmt.Fprintf(&raw, "%s %s RTSP/1.0\r\nCSeq: %d\r\nUser-Agent: AirPlay/550.10\r\nDACP-ID: %016X\r\nActive-Remote: %d\r\nClient-Instance: %016X\r\n", method, path, l.number, uint64(l.id)<<16|1, l.id, uint64(l.id)<<16|1)
	l.number++
	if l.session != "" {
		fmt.Fprintf(&raw, "Session: %s\r\n", l.session)
	}
	for key, value := range head {
		fmt.Fprintf(&raw, "%s: %s\r\n", key, value)
	}
	if kind != "" {
		fmt.Fprintf(&raw, "Content-Type: %s\r\n", kind)
	}
	if len(body) > 0 {
		fmt.Fprintf(&raw, "Content-Length: %d\r\n", len(body))
	}
	raw.WriteString("\r\n")
	raw.Write(body)
	l.conn.SetDeadline(time.Now().Add(10 * time.Second))
	defer l.conn.SetDeadline(time.Time{})
	_, err := l.conn.Write(raw.Bytes())
	var reply airReply
	if err == nil {
		reply, err = readReply(l.reader)
	}
	if err != nil {
		l.fail(err)
	}
	return reply, err
}

func (l *airLine) must(method, path string, head map[string]string, kind string, body []byte) (airReply, error) {
	reply, err := l.ask(method, path, head, kind, body)
	if err != nil {
		return reply, err
	}
	switch reply.code {
	case 200:
		return reply, nil
	case 453:
		return reply, errAirBusy
	case 401, 403, 470:
		return reply, airError(l.air.screen.Name + " 不让连接。请把它的隔空播放设为允许“同一网络中的任何人”，并去掉密码")
	}
	return reply, fmt.Errorf("%s: %d", method, reply.code)
}

func airPort(wanted int) (*net.UDPConn, error) {
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{Port: wanted})
	if err != nil {
		socket, err = net.ListenUDP("udp4", &net.UDPAddr{})
	}
	return socket, err
}

func portOf(socket *net.UDPConn) int { return socket.LocalAddr().(*net.UDPAddr).Port }

func random32() uint32 {
	raw := make([]byte, 4)
	rand.Read(raw)
	return binary.BigEndian.Uint32(raw)
}

// callAirDevice speaks AirPlay 2 where a device has it. Some of those only take
// it from Apple, but still know AirPlay 1.
func callAirDevice(ctx context.Context, a *air) (*airLine, error) {
	line, err := dialAir(ctx, a, a.screen.Air.Two)
	if err == nil || !a.screen.Air.Two || errors.Is(err, errAirBusy) || ctx.Err() != nil {
		return line, err
	}
	if line, older := dialAir(ctx, a, false); older == nil {
		return line, nil
	}
	return nil, err
}

func dialAir(ctx context.Context, a *air, two bool) (_ *airLine, err error) {
	host, port, err := net.SplitHostPort(strings.TrimPrefix(a.screen.Location, airPrefix))
	if err != nil || atHome(host) == nil {
		return nil, errors.New("not in this house")
	}
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp4", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	l := &airLine{air: a, conn: conn, two: two, reader: bufio.NewReader(conn), id: random32(), remote: host, own: conn.LocalAddr().(*net.TCPAddr).IP.String(),
		done: make(chan struct{}), awake: make(chan struct{}, 1), seq: uint16(random32()), time: random32() >> 1, since: time.Now()}
	defer func() {
		if err != nil {
			l.fail(err)
		}
	}()
	if l.control, err = airPort(airControl); err != nil {
		return nil, err
	}
	if l.timing, err = airPort(airTiming); err != nil {
		return nil, err
	}
	if l.data, err = net.ListenUDP("udp4", &net.UDPAddr{}); err != nil {
		return nil, err
	}
	go l.tellTime()
	go l.resend()
	ports := [3]int{}
	if l.two {
		ports, err = l.setUpTwo()
	} else {
		ports, err = l.setUpOne()
	}
	if err != nil {
		return nil, err
	}
	ip := net.ParseIP(host)
	l.dataTo, l.controlTo = &net.UDPAddr{IP: ip, Port: ports[0]}, &net.UDPAddr{IP: ip, Port: ports[1]}
	if _, err = l.must("RECORD", "", map[string]string{"Range": "npt=0-", "RTP-Info": l.where()}, "", nil); err != nil {
		return nil, err
	}
	return l, nil
}

// letIn opens the way back through the network of a container, before the device
// asks for the time; the packet means nothing to it.
func (l *airLine) letIn(port int) {
	if port > 0 {
		l.timing.WriteToUDP([]byte{0x80, 0xff, 0, 0, 0, 0, 0, 0}, &net.UDPAddr{IP: net.ParseIP(l.remote), Port: port})
	}
}

func (l *airLine) where() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fmt.Sprintf("seq=%d;rtptime=%d", l.seq, l.time)
}

func (l *airLine) setUpOne() (ports [3]int, err error) {
	if l.air.screen.Air.Setup {
		// "Unencrypted, please", with a public key that is never used.
		key := make([]byte, 33)
		rand.Read(key)
		key[0] = 1
		if _, err := l.ask("POST", "/auth-setup", nil, "application/octet-stream", key); err != nil {
			return ports, err
		}
	}
	about := fmt.Sprintf("v=0\r\no=iTunes %d 0 IN IP4 %s\r\ns=iTunes\r\nc=IN IP4 %s\r\nt=0 0\r\nm=audio 0 RTP/AVP 96\r\na=rtpmap:96 AppleLossless\r\na=fmtp:96 %d 0 16 40 10 14 2 255 0 0 %d\r\n", l.id, l.own, l.remote, airFrames, airRate)
	if _, err := l.must("ANNOUNCE", "", nil, "application/sdp", []byte(about)); err != nil {
		return ports, err
	}
	reply, err := l.must("SETUP", "", map[string]string{"Transport": fmt.Sprintf("RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;control_port=%d;timing_port=%d", portOf(l.control), portOf(l.timing))}, "", nil)
	if err != nil {
		return ports, err
	}
	l.session = orElse(reply.head.Get("Session"), "1")
	for _, part := range strings.Split(reply.head.Get("Transport"), ";") {
		key, value, _ := strings.Cut(strings.TrimSpace(part), "=")
		for i, name := range []string{"server_port", "control_port", "timing_port"} {
			if key == name {
				ports[i], _ = strconv.Atoi(value)
			}
		}
	}
	l.letIn(ports[2])
	if ports[0] == 0 || ports[1] == 0 {
		return ports, errors.New("no ports")
	}
	return ports, nil
}

const airListKind = "application/x-apple-binary-plist"

func (l *airLine) setUpTwo() (ports [3]int, err error) {
	if err = l.pair(); err != nil {
		return ports, err
	}
	numberOf := func(list map[string]any, key string) int { n, _ := list[key].(uint64); return int(n) }
	mac := fmt.Sprintf("02:%02X:%02X:%02X:%02X:01", byte(l.id>>24), byte(l.id>>16), byte(l.id>>8), byte(l.id))
	raw := make([]byte, 16)
	rand.Read(raw)
	raw[6], raw[8] = raw[6]&15|0x40, raw[8]&0x3f|0x80
	reply, err := l.must("SETUP", "", nil, airListKind, packList(map[string]any{
		"deviceID": mac, "macAddress": mac, "sessionUUID": strings.ToUpper(fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:])),
		"timingPort": portOf(l.timing), "timingProtocol": "NTP", "isMultiSelectAirPlay": true, "groupContainsGroupLeader": false,
		"model": "iPhone14,3", "name": "QNAP Music", "osBuildVersion": "20F66", "osName": "iPhone OS", "osVersion": "16.5",
		"senderSupportsRelay": false, "sourceVersion": "690.7.1", "statsCollectionEnabled": false}))
	if err != nil {
		return ports, err
	}
	about, _ := unpackList(reply.body).(map[string]any)
	l.letIn(numberOf(about, "timingPort"))
	if port := numberOf(about, "eventPort"); port > 0 {
		if err = l.listen(port); err != nil {
			return ports, err
		}
	}
	key := make([]byte, 32)
	rand.Read(key)
	if l.aead, err = chacha20poly1305.New(key); err != nil {
		return ports, err
	}
	reply, err = l.must("SETUP", "", nil, airListKind, packList(map[string]any{"streams": []any{map[string]any{
		"audioFormat": 0x40000, "audioMode": "default", "controlPort": portOf(l.control), "ct": 2, "isMedia": true, "latencyMax": 88200, "latencyMin": 11025,
		"shk": key, "spf": airFrames, "sr": airRate, "type": 96, "supportsDynamicStreamID": false, "streamConnectionID": uint64(l.id)}}}))
	if err != nil {
		return ports, err
	}
	about, _ = unpackList(reply.body).(map[string]any)
	if streams, _ := about["streams"].([]any); len(streams) > 0 {
		stream, _ := streams[0].(map[string]any)
		ports[0], ports[1] = numberOf(stream, "dataPort"), numberOf(stream, "controlPort")
	}
	if ports[0] == 0 || ports[1] == 0 {
		return ports, errors.New("no ports")
	}
	return ports, nil
}

// --- pairing (SRP-6a with the fixed code 3939, then ChaCha20-Poly1305)

var srpPrime, _ = new(big.Int).SetString(""+
	"FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437"+
	"4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05"+
	"98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B"+
	"E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33"+
	"A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864"+
	"D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF", 16)

func hashOf(parts ...[]byte) []byte {
	sum := sha512.New()
	for _, part := range parts {
		sum.Write(part)
	}
	return sum.Sum(nil)
}

func wide(n *big.Int) []byte { return n.FillBytes(make([]byte, 384)) }

type srp struct {
	secret, public *big.Int
	key, proof     []byte
}

func newSrp() *srp {
	raw := make([]byte, 32)
	rand.Read(raw)
	secret := new(big.Int).SetBytes(raw)
	public := new(big.Int).Exp(big.NewInt(5), secret, srpPrime)
	if len(public.Bytes()) < 384 { // programs do not agree on what to do with a zero in front
		return newSrp()
	}
	return &srp{secret: secret, public: public}
}

func (s *srp) meet(salt, theirs []byte) error {
	number := func(raw []byte) *big.Int { return new(big.Int).SetBytes(raw) }
	other, g := number(theirs), big.NewInt(5)
	if len(theirs) > 384 || new(big.Int).Mod(other, srpPrime).Sign() == 0 {
		return errors.New("pairing")
	}
	x := number(hashOf(salt, hashOf([]byte("Pair-Setup:3939"))))
	k := number(hashOf(wide(srpPrime), wide(g)))
	u := number(hashOf(wide(s.public), wide(other)))
	base := new(big.Int).Exp(g, x, srpPrime)
	base.Mod(base.Sub(other, base.Mul(base, k)), srpPrime)
	secret := new(big.Int).Exp(base, new(big.Int).Add(s.secret, new(big.Int).Mul(u, x)), srpPrime)
	s.key = hashOf(secret.Bytes())
	mixed := hashOf(srpPrime.Bytes())
	subtle.XORBytes(mixed, mixed, hashOf(g.Bytes()))
	s.proof = hashOf(mixed, hashOf([]byte("Pair-Setup")), salt, s.public.Bytes(), other.Bytes(), s.key)
	return nil
}

func (s *srp) confirmed(proof []byte) bool {
	return subtle.ConstantTimeCompare(proof, hashOf(s.public.Bytes(), s.proof, s.key)) == 1
}

func packTags(pairs ...any) (raw []byte) {
	for i := 0; i < len(pairs); i += 2 {
		kind, value := byte(pairs[i].(int)), pairs[i+1].([]byte)
		for more := true; more; more = len(value) > 0 {
			size := min(len(value), 255)
			raw = append(append(raw, kind, byte(size)), value[:size]...)
			value = value[size:]
		}
	}
	return raw
}

func unpackTags(raw []byte) map[byte][]byte {
	all := map[byte][]byte{}
	for len(raw) >= 2 && len(raw) >= 2+int(raw[1]) {
		all[raw[0]] = append(all[raw[0]], raw[2:2+int(raw[1])]...)
		raw = raw[2+int(raw[1]):]
	}
	return all
}

func (l *airLine) pair() error {
	const kind = "application/octet-stream"
	head := map[string]string{"X-Apple-HKP": "4"}
	refused := airError(l.air.screen.Name + " 不让连接。请把它的隔空播放设为允许“同一网络中的任何人”，并去掉密码")
	reply, err := l.must("POST", "/pair-setup", head, kind, packTags(0, []byte{0}, 6, []byte{1}, 19, []byte{16}))
	if err != nil {
		return err
	}
	tags := unpackTags(reply.body)
	if tags[7] != nil || tags[2] == nil || tags[3] == nil {
		return refused
	}
	mine := newSrp()
	if err := mine.meet(tags[2], tags[3]); err != nil {
		return err
	}
	if reply, err = l.must("POST", "/pair-setup", head, kind, packTags(6, []byte{3}, 3, wide(mine.public), 4, mine.proof)); err != nil {
		return err
	}
	if tags = unpackTags(reply.body); tags[7] != nil || !mine.confirmed(tags[4]) {
		return refused
	}
	l.shared = mine.key
	safe, err := l.sealed(l.conn, "Control-Salt", "Control-Write-Encryption-Key", "Control-Read-Encryption-Key")
	if err != nil {
		return err
	}
	l.asking.Lock()
	l.conn, l.reader = safe, bufio.NewReader(safe)
	l.asking.Unlock()
	return nil
}

// airSealed is a connection in blocks of up to 1024 bytes, each with its length and tag.
type airSealed struct {
	net.Conn
	out, in   cipher.AEAD
	sent, got uint64
	left      []byte
}

func (l *airLine) sealed(conn net.Conn, salt, write, read string) (*airSealed, error) {
	key := func(info string) (cipher.AEAD, error) {
		raw, err := hkdf.Key(sha512.New, l.shared, []byte(salt), info, 32)
		if err != nil {
			return nil, err
		}
		return chacha20poly1305.New(raw)
	}
	out, err := key(write)
	if err != nil {
		return nil, err
	}
	in, err := key(read)
	return &airSealed{Conn: conn, out: out, in: in}, err
}

func airNonce(count uint64) []byte {
	return binary.LittleEndian.AppendUint64(make([]byte, 4, 12), count)
}

func (c *airSealed) Write(raw []byte) (int, error) {
	var all []byte
	for rest := raw; len(rest) > 0; {
		part := rest[:min(1024, len(rest))]
		rest = rest[len(part):]
		size := binary.LittleEndian.AppendUint16(nil, uint16(len(part)))
		all = c.out.Seal(append(all, size...), airNonce(c.sent), part, size)
		c.sent++
	}
	if _, err := c.Conn.Write(all); err != nil {
		return 0, err
	}
	return len(raw), nil
}

func (c *airSealed) Read(to []byte) (int, error) {
	for len(c.left) == 0 {
		size := make([]byte, 2)
		if _, err := io.ReadFull(c.Conn, size); err != nil {
			return 0, err
		}
		block := make([]byte, int(binary.LittleEndian.Uint16(size))+16)
		if _, err := io.ReadFull(c.Conn, block); err != nil {
			return 0, err
		}
		plain, err := c.in.Open(nil, airNonce(c.got), block, size)
		if err != nil {
			return 0, err
		}
		c.got++
		c.left = plain
	}
	n := copy(to, c.left)
	c.left = c.left[n:]
	return n, nil
}

// listen keeps the line on which a device tells its news; each wants a yes.
func (l *airLine) listen(port int) error {
	var conn net.Conn
	var err error
	for range 5 { // some open it a little late
		if conn, err = net.DialTimeout("tcp4", net.JoinHostPort(l.remote, strconv.Itoa(port)), 3*time.Second); err == nil {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if err != nil {
		return err
	}
	l.events = conn
	safe, err := l.sealed(conn, "Events-Salt", "Events-Read-Encryption-Key", "Events-Write-Encryption-Key")
	if err != nil {
		return err
	}
	go func() {
		reader := bufio.NewReader(safe)
		for {
			news, err := readReply(reader)
			if err != nil {
				return
			}
			fmt.Fprintf(safe, "RTSP/1.0 200 OK\r\nCSeq: %s\r\nContent-Length: 0\r\nAudio-Latency: 0\r\n\r\n", orElse(news.head.Get("CSeq"), "0"))
		}
	}()
	return nil
}

// --- time, lost packets, sound

func airTime(at time.Time) uint64 {
	return uint64(at.Unix()+0x83aa7e80)<<32 | uint64(at.Nanosecond())<<32/1e9
}

func (l *airLine) tellTime() {
	buffer := make([]byte, 128)
	for {
		n, from, err := l.timing.ReadFromUDP(buffer)
		now := airTime(time.Now())
		if err != nil {
			return
		}
		if n < 32 || buffer[1]&0x7f != 0x52 || from.IP.String() != l.remote {
			continue
		}
		reply := append([]byte{0x80, 0xd3}, buffer[2:8]...)
		reply = append(reply, buffer[24:32]...)
		reply = binary.BigEndian.AppendUint64(reply, now)
		reply = binary.BigEndian.AppendUint64(reply, airTime(time.Now()))
		l.timing.WriteToUDP(reply, from)
		l.mu.Lock()
		l.asked++
		l.mu.Unlock()
	}
}

func (l *airLine) resend() {
	buffer := make([]byte, 128)
	for {
		n, from, err := l.control.ReadFromUDP(buffer)
		if err != nil {
			return
		}
		if n < 8 || buffer[1]&0x7f != 0x55 || from.IP.String() != l.remote {
			continue
		}
		first, count := binary.BigEndian.Uint16(buffer[4:]), binary.BigEndian.Uint16(buffer[6:])
		for i := range min(count, airKept) {
			seq := first + i
			l.mu.Lock()
			packet := l.kept[seq%airKept]
			l.mu.Unlock()
			if packet != nil && binary.BigEndian.Uint16(packet[2:]) == seq {
				l.control.WriteToUDP(append([]byte{0x80, 0xd6, packet[2], packet[3]}, packet...), from)
			}
		}
	}
}

// head is the frame that is sent just now.
func (l *airLine) head() uint32 {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.moving {
		return l.time
	}
	return l.zero + uint32(time.Since(l.base).Seconds()*airRate)
}

func (l *airLine) wake() {
	select {
	case l.awake <- struct{}{}:
	default:
	}
}

func (l *airLine) sync(first bool) {
	l.mu.Lock()
	now := time.Now()
	at := l.zero + uint32(now.Sub(l.base).Seconds()*airRate)
	l.mu.Unlock()
	packet := []byte{0x80, 0xd4, 0, 7}
	if first {
		packet[0] = 0x90
	}
	packet = binary.BigEndian.AppendUint32(packet, at-airLatency)
	packet = binary.BigEndian.AppendUint64(packet, airTime(now))
	l.control.WriteToUDP(binary.BigEndian.AppendUint32(packet, at), l.controlTo)
}

// pump sends sound for as long as there is some, in step with the clock.
func (l *airLine) pump() {
	silence := make([]byte, airBytes)
	for {
		select {
		case <-l.done:
			return
		case <-l.awake:
		}
		l.mu.Lock()
		l.base, l.zero, l.moving = time.Now(), l.time, true
		l.mu.Unlock()
		l.sync(true)
		quiet, told, first := 0, time.Now(), true
		for sent := int64(0); ; sent++ {
			due := l.base.Add(time.Duration(sent * airFrames * int64(time.Second) / airRate))
			if wait := time.Until(due); wait > 0 {
				select {
				case <-l.done:
					return
				case <-time.After(wait):
				}
			}
			if time.Since(told) > time.Second {
				l.sync(false)
				told = time.Now()
			}
			l.mu.Lock()
			at := l.time
			l.mu.Unlock()
			piece, rest := l.air.feed(l, at, quiet)
			if rest {
				break
			}
			if piece == nil {
				piece = silence
				quiet += airFrames
			} else {
				quiet = 0
			}
			l.send(piece, first)
			first = false
			if l.broken() != nil {
				return
			}
		}
		l.mu.Lock()
		l.moving = false
		l.mu.Unlock()
	}
}

// inAlac wraps sound as it is: the format has a way to say "not compressed".
func inAlac(piece []byte) []byte {
	raw := make([]byte, 0, airBytes+4)
	var bits uint64
	var filled int
	put := func(value uint64, size int) {
		bits, filled = bits<<size|value, filled+size
		for filled >= 8 {
			filled -= 8
			raw = append(raw, byte(bits>>filled))
		}
	}
	put(1, 3)  // two channels
	put(0, 19) // number, unused, no size, whole samples
	put(1, 1)  // not compressed
	for i := 0; i+1 < len(piece); i += 2 {
		put(uint64(binary.LittleEndian.Uint16(piece[i:])), 16)
	}
	put(7, 3) // the end
	if filled > 0 {
		put(0, 8-filled)
	}
	return raw
}

func (l *airLine) send(piece []byte, first bool) {
	l.mu.Lock()
	packet := []byte{0x80, 0x60}
	if first {
		packet[1] = 0xe0
	}
	packet = binary.BigEndian.AppendUint16(packet, l.seq)
	packet = binary.BigEndian.AppendUint32(packet, l.time)
	packet = binary.BigEndian.AppendUint32(packet, l.id)
	sound := inAlac(piece)
	if l.aead != nil {
		nonce := airNonce(l.count)
		l.count++
		packet = append(l.aead.Seal(packet, nonce, sound, packet[4:12]), nonce[4:]...)
	} else {
		packet = append(packet, sound...)
	}
	l.kept[l.seq%airKept] = packet
	l.seq++
	l.time += airFrames
	l.mu.Unlock()
	l.data.WriteToUDP(packet, l.dataTo)
}

// flush makes a device forget what it has not played yet.
func (l *airLine) flush() {
	for range 100 { // until the pump has noticed
		l.mu.Lock()
		moving := l.moving
		l.mu.Unlock()
		if !moving {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	l.ask("FLUSH", "", map[string]string{"RTP-Info": l.where()}, "", nil)
}

func (l *airLine) keepAlive() {
	every, lost := 2*time.Second, 0
	method, path := "POST", "/feedback"
	if !l.two {
		every = 15 * time.Second
	}
	for {
		select {
		case <-l.done:
			return
		case <-time.After(every):
		}
		reply, err := l.ask(method, path, nil, "", nil)
		if err != nil {
			return
		}
		if reply.code != 200 {
			if lost++; lost == 1 && !l.two {
				method, path = "OPTIONS", "*"
			}
		}
	}
}

// --- volume and what a device shows

func (l *airLine) setVolume(percent float64) error {
	level := -144.0
	if percent > 0 {
		level = -30 + min(percent, 100)*0.3
	}
	_, err := l.ask("SET_PARAMETER", "", nil, "text/parameters", fmt.Appendf(nil, "volume: %.6f\r\n", level))
	return err
}

func (l *airLine) readVolume() float64 {
	reply, err := l.ask("GET_PARAMETER", "", nil, "text/parameters", []byte("volume\r\n"))
	if err != nil || reply.code != 200 {
		return -1
	}
	_, text, ok := strings.Cut(string(reply.body), "volume:")
	level, err := strconv.ParseFloat(strings.TrimSpace(strings.SplitN(text, "\n", 2)[0]), 64)
	if !ok || err != nil || level >= 0 { // full volume is what many say that do not know
		return -1
	}
	return max(0, (level+30)/0.3)
}

func (l *airLine) tell(song airSong, from float64, shows string) {
	l.mu.Lock()
	start := l.time - uint32(from*airRate)
	where, now := map[string]string{"RTP-Info": fmt.Sprintf("seq=%d;rtptime=%d", l.seq, l.time)}, l.time
	l.mu.Unlock()
	if strings.Contains(shows, "2") {
		l.ask("SET_PARAMETER", "", nil, "text/parameters", fmt.Appendf(nil, "progress: %d/%d/%d\r\n", start, now, start+uint32(song.length*airRate)))
	}
	if strings.Contains(shows, "0") {
		var tags []byte
		tag := func(name, value string) []byte {
			return append(binary.BigEndian.AppendUint32([]byte(name), uint32(len(value))), value...)
		}
		for name, value := range map[string]string{"minm": song.title, "asar": song.artist, "asal": song.album} {
			tags = append(tags, tag(name, value)...)
		}
		l.ask("SET_PARAMETER", "", where, "application/x-dmap-tagged", tag("mlit", string(tags)))
	}
	if strings.Contains(shows, "1") && song.cover != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if picture := song.cover(ctx); bytes.HasPrefix(picture, []byte{0xff, 0xd8}) && len(picture) < 1<<20 {
			l.ask("SET_PARAMETER", "", where, "image/jpeg", picture)
		}
	}
}
