package main

// Finding AirPlay devices: loudspeakers, televisions and Apple TVs that answer
// to multicast DNS, and the binary lists ("bplist") they speak in.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

const (
	airKind   = "_raop._tcp.local"
	airPrefix = "airplay:"
)

type dnsRecord struct {
	name   []string
	kind   uint16
	target []string // PTR, SRV
	port   uint16
	text   map[string]string
}

func dnsName(raw []byte, at int) ([]string, int, error) {
	var name []string
	next := -1
	for steps := 0; steps < 128; steps++ {
		if at >= len(raw) {
			break
		}
		size := int(raw[at])
		switch {
		case size == 0:
			if next < 0 {
				next = at + 1
			}
			return name, next, nil
		case size >= 0xc0:
			if at+1 >= len(raw) {
				return nil, 0, errors.New("dns")
			}
			if next < 0 {
				next = at + 2
			}
			at = int(binary.BigEndian.Uint16(raw[at:]) & 0x3fff)
		default:
			if at+1+size > len(raw) {
				return nil, 0, errors.New("dns")
			}
			name = append(name, string(raw[at+1:at+1+size]))
			at += 1 + size
		}
	}
	return nil, 0, errors.New("dns")
}

func dnsRecords(raw []byte) (list []dnsRecord) {
	if len(raw) < 12 {
		return nil
	}
	count := func(i int) int { return int(binary.BigEndian.Uint16(raw[4+2*i:])) }
	at := 12
	for range count(0) {
		_, next, err := dnsName(raw, at)
		if err != nil {
			return nil
		}
		at = next + 4
	}
	for range count(1) + count(2) + count(3) {
		name, next, err := dnsName(raw, at)
		if err != nil || next+10 > len(raw) {
			return list
		}
		one := dnsRecord{name: name, kind: binary.BigEndian.Uint16(raw[next:])}
		from := next + 10
		at = from + int(binary.BigEndian.Uint16(raw[next+8:]))
		if at > len(raw) {
			return list
		}
		switch {
		case one.kind == 12:
			one.target, _, err = dnsName(raw, from)
		case one.kind == 33 && at-from > 6:
			one.port = binary.BigEndian.Uint16(raw[from+4:])
			one.target, _, err = dnsName(raw, from+6)
		case one.kind == 16:
			one.text = map[string]string{}
			for i := from; i < at; {
				size := int(raw[i])
				if i+1+size > at {
					break
				}
				key, value, _ := strings.Cut(string(raw[i+1:i+1+size]), "=")
				one.text[strings.ToLower(key)] = value
				i += 1 + size
			}
		default:
			continue
		}
		if err == nil {
			list = append(list, one)
		}
	}
	return list
}

func dnsQuestion(kind uint16, names ...[]string) []byte {
	raw := binary.BigEndian.AppendUint16([]byte{0, 0, 0, 0}, uint16(len(names)))
	raw = append(raw, 0, 0, 0, 0, 0, 0)
	for _, name := range names {
		for _, label := range name {
			raw = append(append(raw, byte(len(label))), label...)
		}
		raw = binary.BigEndian.AppendUint16(append(raw, 0), kind)
		raw = binary.BigEndian.AppendUint16(raw, 1)
	}
	return raw
}

// airAnswers makes devices out of what one address said.
func airAnswers(host string, packets [][]byte) (list []screen, open [][]string) {
	key := func(name []string) string { return strings.ToLower(strings.Join(name, "\x1f")) }
	ports, texts, names := map[string]uint16{}, map[string]map[string]string{}, map[string][]string{}
	for _, raw := range packets {
		for _, one := range dnsRecords(raw) {
			name := one.name
			switch one.kind {
			case 12:
				name = one.target
			case 33:
				ports[key(name)] = one.port
			case 16:
				texts[key(name)] = one.text
			}
			if len(name) == 4 && strings.EqualFold(strings.Join(name[1:], "."), airKind) {
				names[key(name)] = name
			}
		}
	}
	for at, name := range names {
		port, text := ports[at], texts[at]
		if port == 0 || text == nil {
			open = append(open, name)
			continue
		}
		mac, title, ok := strings.Cut(name[0], "@")
		if !ok {
			title = name[0]
		}
		device := screen{ID: airPrefix + strings.ToLower(mac), Name: short(title, 60), Model: "AirPlay", Location: airPrefix + net.JoinHostPort(host, strconv.Itoa(int(port))),
			Play: "airplay", Volume: "airplay", Manager: "airplay", Air: &airAbout{Model: short(text["am"], 40), Tells: text["md"], Locked: text["pw"] == "true"}}
		low, high, _ := strings.Cut(text["ft"], ",")
		features, _ := strconv.ParseUint(strings.TrimPrefix(low, "0x"), 16, 32)
		more, _ := strconv.ParseUint(strings.TrimPrefix(high, "0x"), 16, 32)
		features |= more << 32
		device.Air.Two = features&(1<<38|1<<48) != 0
		flags, _ := strconv.ParseUint(strings.TrimPrefix(text["sf"], "0x"), 16, 64)
		device.Air.Locked = device.Air.Locked || flags&0x80 != 0
		device.Air.Setup = strings.HasPrefix(text["am"], "AirPort") && slices.Contains(strings.Split(text["et"], ","), "4")
		list = append(list, device)
	}
	return list, open
}

// callAir asks the home network for AirPlay devices. places are answers that an
// app got, as "mdns|address|packet".
func callAir(ctx context.Context, near net.IP, places []string) []screen {
	ctx, cancel := context.WithTimeout(ctx, castLook)
	defer cancel()
	until, _ := ctx.Deadline()
	var mu sync.Mutex
	said := map[string][][]byte{}
	hear := func(host string, raw []byte) {
		if atHome(host) == nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if len(said) < 300 && len(said[host]) < 20 {
			said[host] = append(said[host], slices.Clone(raw))
		}
	}
	for _, place := range places {
		if parts := strings.Split(place, "|"); len(parts) == 3 && parts[0] == "mdns" {
			if raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[2], "=")); err == nil {
				hear(parts[1], raw)
			}
		}
	}
	pause := castLook / 4
	question := dnsQuestion(12, strings.Split(airKind, "."))
	var wait sync.WaitGroup
	addresses, _ := net.InterfaceAddrs()
	for _, one := range addresses {
		network, ok := one.(*net.IPNet)
		if !ok || network.IP.To4() == nil || !(network.IP.IsPrivate() || castOwn && network.IP.IsLoopback()) {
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
			socket.SetReadDeadline(until)
			go func() {
				for range 2 {
					socket.WriteToUDP(question, &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353})
					// From inside a container only questions to a single address get out.
					if near != nil && !network.Contains(near) {
						for last := 1; last < 255; last++ {
							socket.WriteToUDP(question, &net.UDPAddr{IP: net.IPv4(near[0], near[1], near[2], byte(last)), Port: 5353})
						}
					}
					time.Sleep(pause)
				}
			}()
			asked := map[string]bool{}
			mu.Lock()
			for host, packets := range said { // what an app heard may lack the details
				if _, open := airAnswers(host, packets); len(open) > 0 {
					socket.WriteToUDP(dnsQuestion(255, open...), &net.UDPAddr{IP: net.ParseIP(host), Port: 5353})
				}
			}
			mu.Unlock()
			buffer := make([]byte, 9000)
			for {
				n, from, err := socket.ReadFromUDP(buffer)
				if err != nil {
					return
				}
				host := from.IP.String()
				hear(host, buffer[:n])
				if !asked[host] { // some leave the details out
					mu.Lock()
					_, open := airAnswers(host, said[host])
					mu.Unlock()
					if len(open) > 0 {
						asked[host] = true
						socket.WriteToUDP(dnsQuestion(255, open...), from)
					}
				}
			}
		}()
	}
	wait.Wait()
	var list []screen
	mu.Lock()
	defer mu.Unlock()
	for host, packets := range said {
		found, _ := airAnswers(host, packets)
		list = append(list, found...)
	}
	return list
}

// alive says whether an AirPlay device is there.
func (one screen) alive(ctx context.Context) bool {
	host, port, err := net.SplitHostPort(strings.TrimPrefix(one.Location, airPrefix))
	if err != nil || atHome(host) == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, castLook)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(host, port))
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// --- binary lists

func packList(value any) []byte {
	var objects [][]byte
	number := func(n uint64) []byte {
		switch {
		case n < 1<<8:
			return []byte{0x10, byte(n)}
		case n < 1<<16:
			return binary.BigEndian.AppendUint16([]byte{0x11}, uint16(n))
		case n < 1<<32:
			return binary.BigEndian.AppendUint32([]byte{0x12}, uint32(n))
		}
		if n >= 1<<63 { // eight bytes would be negative
			return binary.BigEndian.AppendUint64([]byte{0x14, 0, 0, 0, 0, 0, 0, 0, 0}, n)
		}
		return binary.BigEndian.AppendUint64([]byte{0x13}, n)
	}
	head := func(kind byte, size int) []byte {
		if size < 15 {
			return []byte{kind<<4 | byte(size)}
		}
		return append([]byte{kind<<4 | 15}, number(uint64(size))...)
	}
	var add func(value any) byte
	add = func(value any) byte {
		at := len(objects)
		objects = append(objects, nil)
		var raw []byte
		switch is := value.(type) {
		case bool:
			raw = []byte{8}
			if is {
				raw = []byte{9}
			}
		case int:
			raw = number(uint64(is))
		case uint64:
			raw = number(is)
		case string: // only plain letters are ever sent
			raw = append(head(5, len(is)), is...)
		case []byte:
			raw = append(head(4, len(is)), is...)
		case []any:
			raw = head(10, len(is))
			for _, one := range is {
				raw = append(raw, add(one))
			}
		case map[string]any:
			raw = head(13, len(is))
			var values []byte
			for key, one := range is {
				raw = append(raw, add(key))
				values = append(values, add(one))
			}
			raw = append(raw, values...)
		}
		objects[at] = raw
		return byte(at)
	}
	add(value)
	all := []byte("bplist00")
	var table []byte
	for _, one := range objects {
		table = binary.BigEndian.AppendUint32(table, uint32(len(all)))
		all = append(all, one...)
	}
	start := len(all)
	all = append(append(all, table...), 0, 0, 0, 0, 0, 0, 4, 1)
	all = binary.BigEndian.AppendUint64(all, uint64(len(objects)))
	all = binary.BigEndian.AppendUint64(all, 0)
	return binary.BigEndian.AppendUint64(all, uint64(start))
}

// unpackList gives nil for anything it cannot read.
func unpackList(raw []byte) (value any) {
	defer func() {
		if recover() != nil { // cut off or made up
			value = nil
		}
	}()
	if len(raw) < 40 || !bytes.HasPrefix(raw, []byte("bplist00")) {
		return nil
	}
	end := raw[len(raw)-32:]
	wide, refs := int(end[6]), int(end[7])
	table := int(binary.BigEndian.Uint64(end[24:]))
	number := func(at, size int) (n uint64) {
		for _, b := range raw[at : at+size] {
			n = n<<8 | uint64(b)
		}
		return n
	}
	left := 10000
	var read func(ref, depth int) any
	read = func(ref, depth int) any {
		if left--; left < 0 || depth > 20 {
			panic("list")
		}
		at := int(number(table+ref*wide, wide))
		kind, size := raw[at]>>4, int(raw[at]&15)
		at++
		if kind >= 4 && kind != 8 && size == 15 {
			more := 1 << (raw[at] & 15)
			size = int(number(at+1, more))
			at += 1 + more
		}
		switch kind {
		case 0:
			return size == 9
		case 1:
			return number(at, 1<<size)
		case 2:
			if size == 2 {
				return float64(math.Float32frombits(uint32(number(at, 4))))
			}
			return math.Float64frombits(number(at, 8))
		case 4:
			return slices.Clone(raw[at : at+size])
		case 5:
			return string(raw[at : at+size])
		case 6:
			letters := make([]uint16, 0, 16)
			for i := range size {
				letters = append(letters, uint16(number(at+2*i, 2)))
			}
			return string(utf16.Decode(letters))
		case 10:
			var list []any
			for i := range size {
				list = append(list, read(int(number(at+i*refs, refs)), depth+1))
			}
			return list
		case 13:
			all := map[string]any{}
			for i := range size {
				all[fmt.Sprint(read(int(number(at+i*refs, refs)), depth+1))] = read(int(number(at+(size+i)*refs, refs)), depth+1)
			}
			return all
		}
		return nil
	}
	return read(int(binary.BigEndian.Uint64(end[16:])), 0)
}
