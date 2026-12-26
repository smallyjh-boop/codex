package main

// Plays on a television or loudspeaker in the house (DLNA). The NAS itself tells
// the device what to play and gives it the files, so the music goes on when the
// phone sleeps or the page is closed; players are only the remote control.
//
// Inside a container the NAS often does not hear devices announce themselves.
// The apps then look for them and pass their addresses on.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	avTransport = "urn:schemas-upnp-org:service:AVTransport:1"
	rendering   = "urn:schemas-upnp-org:service:RenderingControl:1"
	manager     = "urn:schemas-upnp-org:service:ConnectionManager:1"
	dlnaFlags   = "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"

	castSongs   = 2000
	castScreens = 30
	castIdle    = 30 * time.Minute // paused for so long: the device is free again
	castConvert = 2 * time.Minute
)

// How long things may take; tests are less patient.
var (
	castEvery = time.Second
	castStart = 15 * time.Second // until a device has begun to play
	castLook  = 3 * time.Second
	castOwn   = false // devices on this machine itself, for tests
)

type screen struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Model    string    `json:"model,omitempty"`
	Location string    `json:"location"`
	Play     string    `json:"play"`
	Volume   string    `json:"volume,omitempty"`
	Manager  string    `json:"manager,omitempty"`
	Air      *airAbout `json:"air,omitempty"` // AirPlay, see airplay.go
}

type casts struct {
	file string

	mu     sync.Mutex
	loaded bool
	kept   struct {
		Base    string   `json:"base"` // this NAS in the home network
		Screens []screen `json:"screens"`
	}
	running map[string]*casting // by account
	ended   map[string]string   // why the last one of an account is over
	made    mixdown
}

// open needs the lock.
func (c *casts) open() {
	if c.loaded {
		return
	}
	c.loaded, c.running, c.ended = true, map[string]*casting{}, map[string]string{}
	if raw, err := os.ReadFile(c.file); err == nil {
		json.Unmarshal(raw, &c.kept)
	}
}

func (c *casts) of(user string) *casting {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.open()
	return c.running[user]
}

// --- finding devices

// atHome: only devices in the house are ever spoken to.
func atHome(host string) net.IP {
	ip := net.ParseIP(host).To4()
	if ip == nil || !(ip.IsPrivate() || castOwn && ip.IsLoopback()) {
		return nil
	}
	return ip
}

var castClient = &http.Client{
	Timeout:       6 * time.Second,
	Transport:     &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: 20 * time.Second},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type xmlDevice struct {
	Name     string `xml:"friendlyName"`
	Model    string `xml:"modelName"`
	ID       string `xml:"UDN"`
	Services []struct {
		Type    string `xml:"serviceType"`
		Control string `xml:"controlURL"`
	} `xml:"serviceList>service"`
	Devices []xmlDevice `xml:"deviceList>device"`
}

func describe(ctx context.Context, location string) (screen, error) {
	from, err := url.Parse(location)
	if err != nil || from.Scheme != "http" || atHome(from.Hostname()) == nil {
		return screen{}, errors.New("not in this house")
	}
	ctx, cancel := context.WithTimeout(ctx, castLook)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, "GET", location, nil)
	if err != nil {
		return screen{}, err
	}
	response, err := castClient.Do(request)
	if err != nil {
		return screen{}, err
	}
	defer response.Body.Close()
	var root struct {
		Base   string    `xml:"URLBase"`
		Device xmlDevice `xml:"device"`
	}
	decoder := xml.NewDecoder(io.LimitReader(response.Body, 512<<10))
	decoder.Strict = false
	if err := decoder.Decode(&root); err != nil {
		return screen{}, err
	}
	base := from
	if other, err := url.Parse(strings.TrimSpace(root.Base)); err == nil && other.Hostname() == from.Hostname() {
		base = other
	}
	found := screen{Location: location}
	var look func(one xmlDevice)
	look = func(one xmlDevice) {
		for _, service := range one.Services {
			control, err := base.Parse(strings.TrimSpace(service.Control))
			if err != nil || control.Hostname() != from.Hostname() || control.Scheme != "http" {
				continue
			}
			kind := strings.TrimSpace(service.Type)
			switch {
			case strings.Contains(kind, ":service:AVTransport:") && found.Play == "":
				found.Play, found.ID, found.Name, found.Model = control.String(), strings.TrimSpace(one.ID), short(strings.TrimSpace(one.Name), 60), short(strings.TrimSpace(one.Model), 60)
			case strings.Contains(kind, ":service:RenderingControl:") && found.Volume == "":
				found.Volume = control.String()
			case strings.Contains(kind, ":service:ConnectionManager:") && found.Manager == "":
				found.Manager = control.String()
			}
		}
		for _, inner := range one.Devices {
			look(inner)
		}
	}
	look(root.Device)
	if found.Play == "" {
		return screen{}, errors.New("plays nothing")
	}
	if found.ID == "" {
		found.ID = location
	}
	if found.Name == "" {
		found.Name = from.Hostname()
	}
	return found, nil
}

// callOut asks the home network who can play; it returns their addresses.
func callOut(ctx context.Context, near net.IP) []string {
	ctx, cancel := context.WithTimeout(ctx, castLook)
	defer cancel()
	question := func(host string) []byte {
		return []byte("M-SEARCH * HTTP/1.1\r\nHOST: " + host + "\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: " + avTransport + "\r\n\r\n")
	}
	group := &net.UDPAddr{IP: net.IPv4(239, 255, 255, 250), Port: 1900}
	var mu sync.Mutex
	var found []string
	var wait sync.WaitGroup
	addresses, _ := net.InterfaceAddrs()
	for _, one := range addresses {
		network, ok := one.(*net.IPNet)
		if !ok || network.IP.To4() == nil || !network.IP.IsPrivate() {
			continue
		}
		wait.Add(1)
		go func() {
			defer wait.Done()
			socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: network.IP})
			if err != nil {
				return
			}
			defer socket.Close()
			until, _ := ctx.Deadline()
			socket.SetReadDeadline(until)
			go func() {
				for range 2 {
					socket.WriteToUDP(question("239.255.255.250:1900"), group)
					// From inside a container only questions to a single address get out.
					if near != nil && !network.Contains(near) {
						for last := 1; last < 255; last++ {
							to := net.IPv4(near[0], near[1], near[2], byte(last))
							socket.WriteToUDP(question(to.String()+":1900"), &net.UDPAddr{IP: to, Port: 1900})
						}
					}
					time.Sleep(castLook / 5)
				}
			}()
			buffer := make([]byte, 4096)
			for {
				n, _, err := socket.ReadFromUDP(buffer)
				if err != nil {
					return
				}
				reply, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(append(slices.Clone(buffer[:n]), "\r\n\r\n"...))), nil)
				if err != nil {
					continue
				}
				if place := reply.Header.Get("Location"); place != "" {
					mu.Lock()
					if len(found) < 100 && !slices.Contains(found, place) {
						found = append(found, place)
					}
					mu.Unlock()
				}
			}
		}()
	}
	wait.Wait()
	return found
}

// baseFrom finds the address at which a device in the house reaches this NAS.
func (c *casts) baseFrom(r *http.Request) string {
	for _, text := range []string{r.Form.Get("base"), "http://" + r.Host} {
		from, err := url.Parse(text)
		if err != nil || from.Scheme != "http" || from.Hostname() == "" {
			continue
		}
		ip := atHome(from.Hostname())
		if ip == nil && net.ParseIP(from.Hostname()) == nil {
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			names, _ := net.DefaultResolver.LookupHost(ctx, from.Hostname())
			cancel()
			for _, name := range names {
				if ip == nil {
					ip = atHome(name)
				}
			}
		}
		if ip == nil || ip.IsLoopback() && !castOwn {
			continue
		}
		base := "http://" + ip.String()
		if port := from.Port(); port != "" {
			base = "http://" + net.JoinHostPort(ip.String(), port)
		}
		c.mu.Lock()
		c.open()
		if c.kept.Base != base {
			c.kept.Base = base
			writeFile(c.file, c.kept)
		}
		c.mu.Unlock()
		return base
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.open()
	return c.kept.Base
}

// find looks for devices; places are addresses that an app found.
func (c *casts) find(ctx context.Context, base string, places []string) []screen {
	var near net.IP
	if from, err := url.Parse(base); err == nil {
		near = atHome(from.Hostname())
	}
	c.mu.Lock()
	c.open()
	known := slices.Clone(c.kept.Screens)
	c.mu.Unlock()
	places = slices.Clone(places[:min(len(places), 100)])
	for _, one := range known {
		if one.Air == nil {
			places = append(places, one.Location)
		}
	}
	var devices []screen
	heard := make(chan struct{})
	go func() {
		defer close(heard)
		devices = callAir(ctx, near, places)
		for _, one := range known { // did not answer this time, but may be there
			if one.Air != nil && !slices.ContainsFunc(devices, func(other screen) bool { return other.ID == one.ID }) && one.alive(ctx) {
				devices = append(devices, one)
			}
		}
	}()
	places = append(places, callOut(ctx, near)...)
	<-heard
	places = slices.DeleteFunc(places, func(place string) bool { return strings.HasPrefix(place, "mdns|") })
	slices.Sort(places)
	places = slices.Compact(places)
	answers := make([]screen, len(places))
	var wait sync.WaitGroup
	turn := make(chan struct{}, 16)
	for i, place := range places {
		wait.Add(1)
		go func() {
			defer wait.Done()
			turn <- struct{}{}
			answers[i], _ = describe(ctx, place)
			<-turn
		}()
	}
	wait.Wait()
	list := []screen{}
	for _, one := range append(answers, devices...) {
		if one.Play != "" && !slices.ContainsFunc(list, func(other screen) bool { return other.ID == one.ID }) {
			list = append(list, one)
		}
	}
	slices.SortFunc(list, func(a, b screen) int { return strings.Compare(a.Name, b.Name) })
	c.mu.Lock()
	defer c.mu.Unlock()
	keep := slices.Clone(list) // those that are off now stay known
	for _, one := range known {
		if !slices.ContainsFunc(keep, func(other screen) bool { return other.ID == one.ID }) {
			keep = append(keep, one)
		}
	}
	keep = keep[:min(len(keep), castScreens)]
	if !reflect.DeepEqual(keep, c.kept.Screens) {
		c.kept.Screens = keep
		if err := writeFile(c.file, c.kept); err != nil {
			log.Print("记住投屏设备：", err)
		}
	}
	return list
}

// --- speaking to a device

type soapError struct{ code string }

func (e soapError) Error() string { return "UPnP " + e.code }

func soap(ctx context.Context, control, service, action string, args ...string) (map[string]string, error) {
	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:` + action + ` xmlns:u="` + service + `">`)
	for i := 0; i < len(args); i += 2 {
		body.WriteString("<" + args[i] + ">" + html.EscapeString(args[i+1]) + "</" + args[i] + ">")
	}
	body.WriteString("</u:" + action + "></s:Body></s:Envelope>")
	request, err := http.NewRequestWithContext(ctx, "POST", control, strings.NewReader(body.String()))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	request.Header["SOAPACTION"] = []string{`"` + service + "#" + action + `"`}
	response, err := castClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	got := map[string]string{}
	decoder := xml.NewDecoder(io.LimitReader(response.Body, 512<<10))
	decoder.Strict = false
	name := ""
	for {
		token, err := decoder.Token()
		if err != nil {
			break
		}
		switch part := token.(type) {
		case xml.StartElement:
			name = part.Name.Local
		case xml.CharData:
			if name != "" {
				got[name] += string(part)
			}
		case xml.EndElement:
			name = ""
		}
	}
	if response.StatusCode != http.StatusOK {
		return got, soapError{orElse(got["errorCode"], response.Status)}
	}
	return got, nil
}

func clock(seconds float64) string {
	whole := int(max(0, seconds))
	return fmt.Sprintf("%d:%02d:%02d", whole/3600, whole/60%60, whole%60)
}

func fromClock(text string) float64 {
	parts, sum := strings.Split(strings.TrimSpace(text), ":"), 0.0
	if len(parts) != 3 {
		return 0
	}
	for _, part := range parts {
		value, err := strconv.ParseFloat(part, 64)
		if err != nil {
			return 0
		}
		sum = sum*60 + value
	}
	return sum
}

// --- one account playing on one device

type castTrack struct {
	number int
	piece  cut
	kind   string // "" sends the file as it is
	mime   string
	cover  string
}

type casting struct {
	s      *server
	user   string
	query  url.Values
	screen screen
	base   string
	token  string
	orders chan func(context.Context)
	stop   context.CancelFunc

	// Everything below belongs to the lock; only run changes the device.
	mu       sync.Mutex
	ids      []string
	index    int
	repeat   string
	serial   int
	tracks   []castTrack // the last ones, newest at the end
	number   int
	due      bool // the current song has to be sent
	want     bool // music is wanted, not a pause
	began    time.Time
	sounds   bool // the device has begun to play this song
	lost     bool // the device forgot the song, for example stopped with its own remote control
	seekTo   float64
	position float64
	at       time.Time // when the position was right
	length   float64
	volume   int
	flac     bool
	plain    bool   // this song as MP3, because FLAC did not work
	refused  int    // songs in a row that did not work as FLAC
	sent     string // the last song
	failures int
	misses   int
	started  bool
	counted  bool
	rested   time.Time
	sleepAt  time.Time
	sleepEnd bool
	problem  string
	quiet    bool // leave the device alone at the end
	air      *air // instead of a DLNA device
}

func (c *casting) tell(ctx context.Context, control, service, action string, args ...string) (map[string]string, error) {
	if c.air != nil {
		return c.air.answer(ctx, action, args...)
	}
	return soap(ctx, control, service, action, args...)
}

func (c *casting) current() string {
	if c.index < 0 || c.index >= len(c.ids) {
		return ""
	}
	return c.ids[c.index]
}

// now needs the lock.
func (c *casting) now() float64 {
	position := c.position
	if c.want && c.sounds && !c.lost && !c.due {
		position += min(time.Since(c.at).Seconds(), 5)
	}
	if c.length > 0 {
		position = min(position, c.length)
	}
	return position
}

func (c *casting) run(ctx context.Context) {
	tick := time.NewTicker(castEvery)
	defer tick.Stop()
	if got, err := c.tell(ctx, c.screen.Manager, manager, "GetProtocolInfo"); err == nil && c.screen.Manager != "" {
		sink := strings.ToLower(got["Sink"])
		c.mu.Lock()
		c.flac = sink == "" || strings.Contains(sink, "flac") || strings.Contains(sink, "http-get:*:*:*") || strings.Contains(sink, "audio/*")
		c.mu.Unlock()
	}
	c.readVolume(ctx)
	for ctx.Err() == nil {
		c.mu.Lock()
		due := c.due && len(c.orders) == 0
		c.mu.Unlock()
		if due {
			c.load(ctx)
			continue
		}
		select {
		case <-ctx.Done():
		case order := <-c.orders:
			order(ctx)
		case <-tick.C:
			c.poll(ctx)
		}
	}
	c.mu.Lock()
	quiet, problem := c.quiet, c.problem
	c.mu.Unlock()
	if !quiet {
		last, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		c.tell(last, c.screen.Play, avTransport, "Stop", "InstanceID", "0")
		cancel()
	}
	if c.air != nil {
		c.air.close()
	}
	all := &c.s.casts
	all.mu.Lock()
	defer all.mu.Unlock()
	if all.running[c.user] == c {
		delete(all.running, c.user)
		all.ended[c.user] = problem
	}
}

func (c *casting) readVolume(ctx context.Context) {
	volume := -1
	if c.screen.Volume != "" {
		if got, err := c.tell(ctx, c.screen.Volume, rendering, "GetVolume", "InstanceID", "0", "Channel", "Master"); err == nil {
			if value, err := strconv.Atoi(strings.TrimSpace(got["CurrentVolume"])); err == nil {
				volume = value
			}
		}
	}
	c.mu.Lock()
	c.volume = volume
	c.mu.Unlock()
}

// over ends it; the device is left to whoever has it now.
func (c *casting) over(why string) {
	c.mu.Lock()
	c.quiet, c.problem = true, why
	c.mu.Unlock()
	c.stop()
}

// prepare finds what to send for a song: as it is where the device can take it.
func (c *casting) prepare(ctx context.Context, id string, flac bool) (castTrack, rawSong, error) {
	if other := c.s.failed.instead(id); other != "" {
		id = other
	}
	song, ok := c.s.fileOf(c.query, id)
	if !ok {
		return castTrack{}, song, errors.New("没有这首歌")
	}
	track := castTrack{piece: cut{audio: song.full()}, mime: "audio/mpeg", cover: id}
	piece, cutOut := c.s.tracks.find(id)
	if cutOut {
		track.piece = piece
	}
	if c.air != nil { // the NAS decodes it anyway
		track.mime = "audio/flac"
		return track, song, nil
	}
	switch is := reallyIs(track.piece.audio); {
	case !cutOut && is == "mp3":
	case !cutOut && is == "flac" && flac && song.Channels <= 2:
		track.mime = "audio/flac"
	case flac:
		track.kind, track.mime = "flac", "audio/flac"
	default:
		track.kind = "mp3"
	}
	if track.kind != "" {
		if _, err := c.s.casts.made.make(ctx, track.piece, track.kind, castConvert); err != nil {
			return track, song, err
		}
	}
	return track, song, nil
}

func (c *casting) load(ctx context.Context) {
	c.mu.Lock()
	c.due = false
	id, playing := c.current(), c.sounds && !c.lost
	if id != c.sent {
		c.sent, c.plain = id, false
	}
	flac := c.flac && !c.plain
	c.sounds, c.lost, c.started, c.counted, c.length = false, false, false, false, 0
	c.position, c.at, c.began = c.seekTo, time.Now(), time.Now()
	c.mu.Unlock()
	if id == "" {
		return
	}
	if playing {
		c.tell(ctx, c.screen.Play, avTransport, "Stop", "InstanceID", "0")
	}
	track, song, err := c.prepare(ctx, id, flac)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		log.Printf("投屏放不了《%s》：%v", song.Title, err)
		c.failed(false)
		return
	}
	c.mu.Lock()
	if c.due { // something else was chosen meanwhile
		c.mu.Unlock()
		return
	}
	c.number++
	track.number = c.number
	c.tracks = append(c.tracks, track)
	c.tracks = slices.Clone(c.tracks[max(0, len(c.tracks)-4):])
	c.length = song.Duration
	want := c.want
	place := fmt.Sprintf("%s/cast/%s/%d", c.base, c.token, track.number)
	c.mu.Unlock()
	address := place + "." + map[string]string{"audio/mpeg": "mp3", "audio/flac": "flac"}[track.mime]
	title, artist, album := song.Title, song.Artist, song.Album
	c.s.catalog.mu.Lock()
	if fact, ok := c.s.catalog.found[id]; ok && fact.Title != "" {
		title = fact.Title
	}
	c.s.catalog.mu.Unlock()
	if c.air != nil {
		c.air.mu.Lock()
		c.air.song = airSong{piece: track.piece, title: title, artist: artist, album: album, length: song.Duration, cover: func(ctx context.Context) []byte { return c.picture(ctx, track.cover) }}
		c.air.mu.Unlock()
	}
	text := html.EscapeString
	about := `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
		`<item id="` + strconv.Itoa(track.number) + `" parentID="0" restricted="1"><dc:title>` + text(title) + `</dc:title><dc:creator>` + text(artist) + `</dc:creator><upnp:artist>` + text(artist) +
		`</upnp:artist><upnp:album>` + text(album) + `</upnp:album><upnp:albumArtURI>` + place + `.jpg</upnp:albumArtURI><upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
		`<res protocolInfo="http-get:*:` + track.mime + `:` + dlnaFlags + `" duration="` + clock(song.Duration) + `">` + address + `</res></item></DIDL-Lite>`
	if _, err = c.tell(ctx, c.screen.Play, avTransport, "SetAVTransportURI", "InstanceID", "0", "CurrentURI", address, "CurrentURIMetaData", about); err == nil && want {
		_, err = c.tell(ctx, c.screen.Play, avTransport, "Play", "InstanceID", "0", "Speed", "1")
		var said soapError
		if errors.As(err, &said) && said.code == "701" { // still busy with the new address
			time.Sleep(castEvery)
			_, err = c.tell(ctx, c.screen.Play, avTransport, "Play", "InstanceID", "0", "Speed", "1")
		}
	}
	if err != nil && ctx.Err() == nil {
		log.Printf("投屏到 %s：%v", c.screen.Name, err)
		var said soapError
		var refused airError
		if errors.As(err, &said) {
			c.failed(c.air == nil)
		} else if errors.As(err, &refused) {
			c.over(string(refused))
		} else {
			c.over("连不上 " + c.screen.Name)
		}
		return
	}
	c.mu.Lock()
	c.began = time.Now()
	if !want {
		c.lost = true // sent again when it shall play
	}
	c.mu.Unlock()
}

// failed tries MP3, which everything plays, and then the next song.
func (c *casting) failed(device bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if device && c.flac && !c.plain {
		c.refused++
		c.plain, c.due, c.flac = true, true, c.refused < 2
		return
	}
	c.failures++
	c.problem = "这首在 " + c.screen.Name + " 上放不出来"
	c.seekTo = 0
	if c.failures < 3 && c.index+1 < len(c.ids) {
		c.index++
		c.due = true
		return
	}
	c.want, c.lost, c.rested = false, true, time.Now()
}

func (c *casting) poll(ctx context.Context) {
	c.mu.Lock()
	if !c.sleepAt.IsZero() && time.Now().After(c.sleepAt) {
		c.sleepAt = time.Time{}
		c.mu.Unlock()
		c.pause(ctx)
		return
	}
	idle, lost := !c.want && time.Since(c.rested) > castIdle, c.lost
	c.mu.Unlock()
	if idle {
		c.over("")
		return
	}
	state, err := c.tell(ctx, c.screen.Play, avTransport, "GetTransportInfo", "InstanceID", "0")
	var place map[string]string
	if err == nil {
		place, err = c.tell(ctx, c.screen.Play, avTransport, "GetPositionInfo", "InstanceID", "0")
	}
	if ctx.Err() != nil {
		return
	}
	var refused airError
	if errors.As(err, &refused) {
		c.over(string(refused))
		return
	}
	hint := ""
	if c.air != nil {
		hint = c.air.hint()
	}
	c.mu.Lock()
	if c.due { // another song was chosen meanwhile
		c.mu.Unlock()
		return
	}
	var said soapError
	if err != nil && !errors.As(err, &said) {
		c.misses++
		gone := c.misses >= 5
		c.mu.Unlock()
		if gone {
			c.over(c.screen.Name + " 关了，或者连不上了")
		}
		return
	}
	c.misses = 0
	track := place["TrackURI"]
	if strings.HasPrefix(track, "http") && !strings.Contains(track, "/cast/"+c.token+"/") && (c.sounds || lost) {
		c.mu.Unlock()
		c.over(c.screen.Name + " 在放别的了")
		return
	}
	position := fromClock(place["RelTime"])
	if length := fromClock(place["TrackDuration"]); length > 0 && c.sounds {
		c.length = length
	}
	switch state["CurrentTransportState"] {
	case "PLAYING":
		if lost {
			break
		}
		if !c.sounds && c.seekTo > 0 {
			to := c.seekTo
			c.seekTo = 0
			c.sounds, c.position, c.at = true, to, time.Now()
			c.mu.Unlock()
			c.tell(ctx, c.screen.Play, avTransport, "Seek", "InstanceID", "0", "Unit", "REL_TIME", "Target", clock(to))
			return
		}
		c.sounds, c.want, c.failures = true, true, 0
		c.position, c.at = position, time.Now()
		if position > 3 {
			c.problem = hint
			if !c.plain {
				c.refused = 0
			}
		}
		c.s.updates.lastPlay.Store(time.Now().Unix())
		id := c.current()
		if !c.started {
			c.started = true
			go c.scrobble(id, false)
			go c.ahead(ctx)
		}
		if !c.counted && c.length > 0 && position >= min(c.length/2, 240) {
			c.counted = true
			go c.scrobble(id, true)
		}
	case "PAUSED_PLAYBACK":
		if c.sounds && !lost {
			if c.want {
				c.rested = time.Now()
			}
			c.want = false
			if position > 0 {
				c.position = position
			}
		}
	case "STOPPED", "NO_MEDIA_PRESENT":
		switch {
		case lost || !c.want && !c.sounds:
		case !c.sounds:
			if time.Since(c.began) > castStart {
				c.mu.Unlock()
				c.failed(true)
				return
			}
		case c.want && (c.length == 0 || c.now() >= c.length-6):
			c.ended()
		default: // somebody pressed stop on the device
			c.position = c.now()
			c.want, c.lost, c.rested = false, true, time.Now()
		}
	default:
		if !c.sounds && c.want && !lost && time.Since(c.began) > 2*castStart {
			c.mu.Unlock()
			c.failed(true)
			return
		}
	}
	c.mu.Unlock()
}

// ended goes on after a song was heard to its end; it needs the lock.
func (c *casting) ended() {
	c.seekTo = 0
	switch {
	case c.sleepEnd:
		c.sleepEnd = false
		if c.index+1 < len(c.ids) {
			c.index++
		}
	case c.repeat == "one":
		c.due = true
		return
	case c.index+1 < len(c.ids):
		c.index++
		c.due = true
		return
	case c.repeat == "all":
		c.index, c.due = 0, true
		return
	}
	c.want, c.lost, c.position, c.rested = false, true, 0, time.Now()
}

// ahead makes the next song ready, so that it starts at once.
func (c *casting) ahead(ctx context.Context) {
	c.mu.Lock()
	next, flac := "", c.flac
	if c.index+1 < len(c.ids) && c.repeat != "one" {
		next = c.ids[c.index+1]
	}
	c.mu.Unlock()
	if next != "" {
		c.prepare(ctx, next, flac)
	}
}

func (c *casting) scrobble(id string, played bool) {
	ask := url.Values{"id": {id}, "submission": {strconv.FormatBool(played)}, "time": {strconv.FormatInt(time.Now().UnixMilli(), 10)}}
	for key, value := range c.query {
		ask[key] = value
	}
	c.s.nav.ask("scrobble", ask, &struct{}{})
}

func (c *casting) pause(ctx context.Context) {
	c.mu.Lock()
	c.position, c.at = c.now(), time.Now()
	c.want, c.rested = false, time.Now()
	sounds := c.sounds && !c.lost
	c.mu.Unlock()
	if !sounds {
		c.mu.Lock()
		c.seekTo, c.lost = c.position, true
		c.mu.Unlock()
		c.tell(ctx, c.screen.Play, avTransport, "Stop", "InstanceID", "0")
		return
	}
	if _, err := c.tell(ctx, c.screen.Play, avTransport, "Pause", "InstanceID", "0"); err != nil {
		c.tell(ctx, c.screen.Play, avTransport, "Stop", "InstanceID", "0") // some cannot pause
		c.mu.Lock()
		c.lost = true
		c.mu.Unlock()
	}
}

func (c *casting) play(ctx context.Context) {
	c.mu.Lock()
	c.want, c.problem = true, ""
	if !c.lost {
		c.at = time.Now()
		c.mu.Unlock()
		if _, err := c.tell(ctx, c.screen.Play, avTransport, "Play", "InstanceID", "0", "Speed", "1"); err == nil {
			return
		}
		c.mu.Lock()
	}
	c.due, c.seekTo = true, c.position
	c.mu.Unlock()
}

func (c *casting) seek(ctx context.Context, to float64) {
	c.mu.Lock()
	c.position, c.at = to, time.Now()
	direct := c.sounds && !c.lost
	if !direct {
		c.seekTo = to
	}
	c.mu.Unlock()
	if direct {
		c.tell(ctx, c.screen.Play, avTransport, "Seek", "InstanceID", "0", "Unit", "REL_TIME", "Target", clock(to))
	}
}

func (c *casting) view(all bool) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	sleep := 0
	if c.sleepEnd {
		sleep = -1
	} else if !c.sleepAt.IsZero() {
		sleep = max(1, int(time.Until(c.sleepAt).Seconds()))
	}
	got := map[string]any{"on": true, "screen": c.screen.ID, "name": c.screen.Name, "serial": c.serial, "index": c.index, "id": c.current(), "playing": c.want,
		"moving": c.want && c.sounds && !c.lost && !c.due, "position": c.now(), "duration": c.length, "volume": c.volume, "repeat": c.repeat, "sleep": sleep, "problem": c.problem}
	if all {
		got["ids"] = c.ids
	}
	return got
}

// --- what players ask for

func (s *server) cast(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 512<<10)
	reply := func(value map[string]any) {
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion, "qnapCast": value}})
	}
	refuse := func(code int, message string) {
		answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "failed", "version": apiVersion, "error": map[string]any{"code": code, "message": message}}})
	}
	query := credentials(r)
	if !s.nav.allowed(query) {
		refuse(40, "Wrong username or password")
		return
	}
	user := strings.ToLower(query.Get("u"))
	number := func(key string) float64 {
		value, err := strconv.ParseFloat(r.Form.Get(key), 64)
		if err != nil || !(value >= 0 && value < 1e7) {
			return 0
		}
		return value
	}
	songs := func() []string {
		if r.Form.Get("songs") == "" {
			return nil
		}
		ids := url.Values{"id": strings.Split(r.Form.Get("songs"), ",")}
		s.copies.known(ids)
		return ids["id"][:min(len(ids["id"]), castSongs)]
	}
	order := r.Form.Get("do")
	switch order {
	case "find":
		base := s.casts.baseFrom(r)
		list := []map[string]any{}
		for _, one := range s.casts.find(r.Context(), base, strings.Fields(r.Form.Get("found"))) {
			list = append(list, map[string]any{"id": one.ID, "name": one.Name, "model": one.Model})
		}
		reply(map[string]any{"screens": list, "base": base != ""})
		return
	case "start":
		base := s.casts.baseFrom(r)
		if base == "" {
			refuse(0, "还不知道 NAS 在家里的地址。请先在家里用 NAS 的 IP 地址打开一次播放器。")
			return
		}
		s.casts.mu.Lock()
		s.casts.open()
		at := slices.IndexFunc(s.casts.kept.Screens, func(one screen) bool { return one.ID == r.Form.Get("screen") })
		var chosen screen
		if at >= 0 {
			chosen = s.casts.kept.Screens[at]
		}
		s.casts.mu.Unlock()
		ids := songs()
		if at < 0 || len(ids) == 0 {
			refuse(70, "找不到这台设备，请重新找一次。")
			return
		}
		if chosen.Air != nil {
			if !chosen.alive(r.Context()) {
				refuse(0, chosen.Name+" 现在连不上，可能关了。")
				return
			}
		} else if now, err := describe(r.Context(), chosen.Location); err != nil || now.ID != chosen.ID {
			refuse(0, chosen.Name+" 现在连不上，可能关了。")
			return
		} else {
			chosen = now
		}
		secret := make([]byte, 16)
		rand.Read(secret)
		ctx, stop := context.WithCancel(s.background())
		one := &casting{s: s, user: user, query: query, screen: chosen, base: base, token: hex.EncodeToString(secret), orders: make(chan func(context.Context), 32), stop: stop,
			ids: ids, index: min(int(number("index")), len(ids)-1), repeat: repeatOf(r.Form.Get("repeat")), serial: int(number("serial")),
			due: true, want: r.Form.Get("paused") == "", seekTo: number("position"), position: number("position"), volume: -1, flac: true, at: time.Now(), rested: time.Now()}
		if chosen.Air != nil {
			one.air = newAir(chosen)
		}
		s.casts.mu.Lock()
		before := s.casts.running[user]
		s.casts.running[user] = one
		delete(s.casts.ended, user)
		s.casts.mu.Unlock()
		if before != nil {
			before.mu.Lock()
			before.quiet = before.screen.ID == chosen.ID
			before.mu.Unlock()
			before.stop()
		}
		log.Printf("投屏到 %s", chosen.Name)
		go one.run(ctx)
		reply(one.view(false))
		return
	}
	one := s.casts.of(user)
	if one == nil {
		s.casts.mu.Lock()
		why := s.casts.ended[user]
		s.casts.mu.Unlock()
		reply(map[string]any{"on": false, "problem": why})
		return
	}
	var act func(context.Context)
	one.mu.Lock()
	jump := func(to int, position float64) {
		one.index, one.due, one.want, one.seekTo, one.position, one.problem, one.failures = to, true, r.Form.Get("paused") == "", position, position, "", 0
		one.at, one.rested, one.length = time.Now(), time.Now(), 0
	}
	switch order {
	case "queue":
		if ids := songs(); len(ids) > 0 {
			before, index := one.current(), min(int(number("index")), len(ids)-1)
			one.ids = ids
			if one.index = index; r.Form.Has("position") || one.current() != before {
				jump(index, number("position"))
			}
		}
	case "jump":
		if to := int(number("index")); to < len(one.ids) {
			jump(to, number("position"))
		}
	case "repeat":
		one.repeat = repeatOf(r.Form.Get("repeat"))
	case "sleep":
		one.sleepAt, one.sleepEnd = time.Time{}, r.Form.Get("song") == "true"
		if seconds := number("seconds"); seconds > 0 && !one.sleepEnd {
			one.sleepAt = time.Now().Add(time.Duration(seconds) * time.Second)
		}
	case "play":
		one.want = true
		act = one.play
	case "pause":
		one.position, one.at = one.now(), time.Now()
		one.want = false
		act = one.pause
	case "seek":
		to := number("position")
		one.position, one.at = to, time.Now()
		act = func(ctx context.Context) { one.seek(ctx, to) }
	case "volume":
		if volume := min(int(number("volume")), 100); one.screen.Volume != "" {
			one.volume = volume
			act = func(ctx context.Context) {
				one.tell(ctx, one.screen.Volume, rendering, "SetVolume", "InstanceID", "0", "Channel", "Master", "DesiredVolume", strconv.Itoa(volume))
			}
		}
	case "stop":
		one.mu.Unlock()
		one.stop()
		s.casts.mu.Lock()
		if s.casts.running[user] == one {
			delete(s.casts.running, user)
		}
		s.casts.mu.Unlock()
		reply(map[string]any{"on": false})
		return
	}
	if r.Form.Has("serial") {
		one.serial = int(number("serial"))
	}
	one.mu.Unlock()
	if act == nil {
		act = func(context.Context) {} // wakes it, there may be a song due
	}
	if order != "" && order != "state" {
		select {
		case one.orders <- act:
		default:
		}
	}
	reply(one.view(r.Form.Get("ids") != ""))
}

func repeatOf(text string) string {
	if text == "all" || text == "one" {
		return text
	}
	return "off"
}

func (s *server) background() context.Context {
	if s.ctx != nil {
		return s.ctx
	}
	return context.Background()
}

func (c *casting) pictureOf(ctx context.Context, id string) *http.Request {
	ask := url.Values{"id": {coverMark + id + artMark + "mf-" + id}, "size": {"600"}}
	for key, value := range c.query {
		ask[key] = value
	}
	inner, _ := http.NewRequestWithContext(ctx, "GET", "/rest/getCoverArt?"+ask.Encode(), nil)
	return inner
}

func (c *casting) picture(ctx context.Context, id string) []byte {
	kept := &inMemory{head: http.Header{}}
	c.s.cover(kept, c.pictureOf(ctx, id))
	return kept.Bytes()
}

// inMemory takes an answer that is not for the network.
type inMemory struct {
	bytes.Buffer
	head http.Header
}

func (m *inMemory) Header() http.Header { return m.head }
func (m *inMemory) WriteHeader(int)     {}

// castFile gives a device the song it was told to play. The address holds a
// secret that is only good for the last few songs of what plays now.
func (s *server) castFile(w http.ResponseWriter, r *http.Request) {
	token, name, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/cast/"), "/")
	number, _ := strconv.Atoi(strings.TrimSuffix(name, filepath.Ext(name)))
	var one *casting
	s.casts.mu.Lock()
	for _, running := range s.casts.running {
		if running.token == token {
			one = running
		}
	}
	s.casts.mu.Unlock()
	if one == nil || r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	one.mu.Lock()
	at := slices.IndexFunc(one.tracks, func(track castTrack) bool { return track.number == number })
	var track castTrack
	if at >= 0 {
		track = one.tracks[at]
	}
	one.mu.Unlock()
	if at < 0 {
		http.NotFound(w, r)
		return
	}
	if filepath.Ext(name) == ".jpg" {
		s.cover(w, one.pictureOf(r.Context(), track.cover))
		return
	}
	path := track.piece.audio
	if track.kind != "" {
		var err error
		if path, err = s.casts.made.make(r.Context(), track.piece, track.kind, castConvert); err != nil {
			w.WriteHeader(http.StatusUnsupportedMediaType)
			return
		}
	}
	file, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	head := w.Header()
	head.Set("Content-Type", track.mime)
	head["transferMode.dlna.org"] = []string{"Streaming"}
	head["contentFeatures.dlna.org"] = []string{dlnaFlags}
	http.ServeContent(w, r, "", time.Time{}, file)
}
