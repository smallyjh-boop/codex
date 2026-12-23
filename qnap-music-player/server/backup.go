package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// A backup is a folder with Navidrome's database (accounts, favourites,
// playlists, play counts) and our own settings and corrections.

const keepBackups = 10

var (
	ownFiles   = []string{"admin", "edits.json", "settings.json", "online.json", "app-key.pem"}
	backupName = regexp.MustCompile(`^\d{4}-\d\d-\d\d_\d{6}(-before)?$`)
)

type backup struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

func backupDir(data string) string { return filepath.Join(data, "backup") }

func backups(data string) []backup {
	list := []backup{}
	entries, _ := os.ReadDir(backupDir(data))
	for _, entry := range entries {
		if !backupName.MatchString(entry.Name()) {
			continue
		}
		item := backup{Name: entry.Name()}
		files, _ := os.ReadDir(filepath.Join(backupDir(data), entry.Name()))
		for _, file := range files {
			if info, err := file.Info(); err == nil {
				item.Size += info.Size()
			}
		}
		list = append(list, item)
	}
	slices.SortFunc(list, func(a, b backup) int { return strings.Compare(b.Name, a.Name) }) // newest first
	return list
}

func navidromeTool(data string, more []string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, env("NAVIDROME", "/app/navidrome"), append([]string{"-n"}, args...)...)
	command.Env = append(append(os.Environ(), "ND_DATAFOLDER="+data, "ND_LOGLEVEL=error"), more...)
	if out, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("%w %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func copyFile(from, to string) error {
	raw, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, raw, 0o600)
}

func makeBackup(data, mark string) error {
	name := time.Now().Format("2006-01-02_150405") + mark
	dir := filepath.Join(backupDir(data), "."+name) // visible once complete
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := navidromeTool(data, []string{"ND_BACKUP_PATH=" + dir, "ND_BACKUP_COUNT=1"}, "backup", "create"); err != nil {
		return err
	}
	made, _ := filepath.Glob(filepath.Join(dir, "navidrome_backup_*.db"))
	if len(made) != 1 {
		return errors.New("备份里没有数据库")
	}
	if err := os.Rename(made[0], filepath.Join(dir, "navidrome.db")); err != nil {
		return err
	}
	for _, file := range ownFiles {
		if err := copyFile(filepath.Join(data, "qnap", file), filepath.Join(dir, file)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err := os.Rename(dir, filepath.Join(backupDir(data), name)); err != nil {
		return err
	}
	for i, old := range backups(data) {
		if i >= keepBackups {
			os.RemoveAll(filepath.Join(backupDir(data), old.Name))
		}
	}
	return nil
}

// daily makes one backup a day.
func daily(ctx context.Context, data string, ready func() bool) {
	for {
		list := backups(data)
		today := time.Now().Format("2006-01-02")
		if ready() && (len(list) == 0 || !strings.HasPrefix(list[0].Name, today)) {
			if err := makeBackup(data, ""); err != nil {
				log.Print("备份失败：", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Hour):
		}
	}
}

func restoreMark(data string) string { return filepath.Join(data, "qnap", "restore") }

// askRestore notes which backup to put back; that happens at the next start,
// while nothing uses the database.
func askRestore(data, name string) error {
	if !slices.ContainsFunc(backups(data), func(b backup) bool { return b.Name == name }) {
		return errors.New("没有这个备份。")
	}
	return os.WriteFile(restoreMark(data), []byte(name), 0o600)
}

func restoreIfAsked(data string) {
	raw, err := os.ReadFile(restoreMark(data))
	if err != nil {
		return
	}
	os.Remove(restoreMark(data)) // tried once, so a bad backup cannot stop every start
	name := string(raw)
	if !backupName.MatchString(name) {
		return
	}
	// Copied first: the safety copy below may push the oldest backup out.
	from := filepath.Join(backupDir(data), ".restore")
	os.RemoveAll(from)
	defer os.RemoveAll(from)
	if err := os.CopyFS(from, os.DirFS(filepath.Join(backupDir(data), name))); err != nil {
		log.Print("恢复失败：", err)
		return
	}
	if err := makeBackup(data, "-before"); err != nil {
		log.Print("恢复前的备份没有做成，所以没有恢复：", err)
		return
	}
	if err := navidromeTool(data, nil, "backup", "restore", "-b", filepath.Join(from, "navidrome.db"), "-f"); err != nil {
		log.Print("恢复失败：", err)
		return
	}
	for _, file := range ownFiles {
		target := filepath.Join(data, "qnap", file)
		if err := copyFile(filepath.Join(from, file), target); os.IsNotExist(err) {
			if file == "online.json" || file == "app-key.pem" {
				continue // older backups have none; asking again would take hours
			}
			os.Remove(target) // there was none at that time
		} else if err != nil {
			log.Print("恢复失败：", err)
		}
	}
	log.Print("已恢复备份 ", name)
}
