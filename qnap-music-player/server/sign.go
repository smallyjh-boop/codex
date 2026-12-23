package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"time"
)

// Android only updates an app that carries the same signature as the installed
// one. The key is made here, once, and never leaves the NAS: the releases on
// GitHub are unsigned and get their signature when they arrive.
// https://source.android.com/docs/security/features/apksigning/v2

type appKey struct {
	key  *ecdsa.PrivateKey
	cert []byte
}

func loadKey(file string) (*appKey, error) {
	raw, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return newKey(file)
	}
	if err != nil {
		return nil, err
	}
	first, rest := pem.Decode(raw)
	second, _ := pem.Decode(rest)
	if first == nil || second == nil {
		return nil, errors.New("签名钥匙坏了：" + file)
	}
	key, err := x509.ParseECPrivateKey(first.Bytes)
	return &appKey{key, second.Bytes}, err
}

func newKey(file string) (*appKey, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	about := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "QNAP Music"},
		NotBefore: time.Now().AddDate(0, 0, -1), NotAfter: time.Now().AddDate(50, 0, 0)}
	cert, err := x509.CreateCertificate(rand.Reader, about, about, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	secret, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	text := append(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: secret}), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert})...)
	if err := os.WriteFile(file+".new", text, 0o600); err != nil {
		return nil, err
	}
	return &appKey{key, cert}, os.Rename(file+".new", file)
}

func u32(n int) []byte { return binary.LittleEndian.AppendUint32(nil, uint32(n)) }

func u64(n int) []byte { return binary.LittleEndian.AppendUint64(nil, uint64(n)) }

// counted puts the length in front.
func counted(parts ...[]byte) []byte {
	all := bytes.Join(parts, nil)
	return append(u32(len(all)), all...)
}

func (k *appKey) sign(apk []byte) ([]byte, error) {
	const ecdsaSHA256, schemeV2 = 0x0201, 0x7109871a
	end := bytes.LastIndex(apk, []byte("PK\x05\x06"))
	if end < 0 || end+22 > len(apk) {
		return nil, errors.New("不是安装包")
	}
	list := int(binary.LittleEndian.Uint32(apk[end+16:]))
	if list > end || list < 24 || string(apk[list-16:list]) == "APK Sig Block 42" {
		return nil, errors.New("安装包不对或已有签名")
	}
	var sums []byte
	count := 0
	for _, section := range [][]byte{apk[:list], apk[list:end], apk[end:]} {
		for len(section) > 0 {
			part := section[:min(len(section), 1<<20)]
			section = section[len(part):]
			sum := sha256.New()
			sum.Write([]byte{0xa5})
			sum.Write(u32(len(part)))
			sum.Write(part)
			sums = sum.Sum(sums)
			count++
		}
	}
	digest := sha256.Sum256(append(append([]byte{0x5a}, u32(count)...), sums...))
	signed := bytes.Join([][]byte{counted(counted(u32(ecdsaSHA256), counted(digest[:]))), counted(counted(k.cert)), counted()}, nil)
	hash := sha256.Sum256(signed)
	signature, err := ecdsa.SignASN1(rand.Reader, k.key, hash[:])
	if err != nil {
		return nil, err
	}
	public, err := x509.MarshalPKIXPublicKey(&k.key.PublicKey)
	if err != nil {
		return nil, err
	}
	signer := counted(counted(signed), counted(counted(u32(ecdsaSHA256), counted(signature))), counted(public))
	value := counted(signer)
	size := 8 + 4 + len(value) + 8 + 16
	block := bytes.Join([][]byte{u64(size), u64(4 + len(value)), u32(schemeV2), value, u64(size), []byte("APK Sig Block 42")}, nil)
	made := bytes.Join([][]byte{apk[:list], block, apk[list:]}, nil)
	binary.LittleEndian.PutUint32(made[end+len(block)+16:], uint32(list+len(block)))
	return made, nil
}
