package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// The apps look for this NAS by themselves when its address has changed. Before
// they send their login to an address they found, it has to prove that it is the
// same NAS: at home they learned a secret, and only who knows it can answer.

type identity struct {
	file   string
	mu     sync.Mutex
	secret string
}

func (i *identity) get() (string, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.secret != "" {
		return i.secret, nil
	}
	raw, err := os.ReadFile(i.file)
	if err == nil && len(strings.TrimSpace(string(raw))) == 64 {
		i.secret = strings.TrimSpace(string(raw))
		return i.secret, nil
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	fresh := make([]byte, 32)
	if _, err := rand.Read(fresh); err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(i.file), 0o755); err != nil {
		return "", err
	}
	secret := hex.EncodeToString(fresh)
	if err := os.WriteFile(i.file, []byte(secret), 0o600); err != nil {
		return "", err
	}
	i.secret = secret
	return secret, nil
}

func proof(secret, question string) string {
	sum := hmac.New(sha256.New, []byte(secret))
	sum.Write([]byte(question))
	return hex.EncodeToString(sum.Sum(nil))
}

// qnapWho gives listeners the secret; with a question ("ask") it answers anybody with the proof.
func (s *server) who(w http.ResponseWriter, r *http.Request) {
	query := credentials(r)
	question := r.Form.Get("ask")
	if len(question) > 100 || question == "" && !s.nav.allowed(query) {
		http.NotFound(w, r)
		return
	}
	secret, err := s.identity.get()
	if err != nil {
		http.Error(w, "读不了身份文件", http.StatusInternalServerError)
		return
	}
	reply := map[string]any{"secret": secret}
	if question != "" {
		reply = map[string]any{"proof": proof(secret, question)}
	}
	answer(w, http.StatusOK, map[string]any{"subsonic-response": map[string]any{"status": "ok", "version": apiVersion, "qnapWho": reply}})
}
