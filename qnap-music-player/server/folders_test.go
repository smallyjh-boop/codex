package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// A NAS as QTS lays it out: the folders are links to one of the disks.
func shareFolder(t *testing.T) string {
	root := t.TempDir()
	for _, name := range []string{"CACHEDEV1_DATA/Music/华语", "CACHEDEV1_DATA/“精选”", "CACHEDEV1_DATA/.qpkg", "external"} {
		if err := os.MkdirAll(filepath.Join(root, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range map[string]string{"Music": "CACHEDEV1_DATA/Music", "“精选”": "/share/CACHEDEV1_DATA/“精选”", "etc": "/etc"} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOST_DIR", root)
	t.Setenv("SHARE_DIR", "/share")
	return root
}

func TestTypedAddresses(t *testing.T) {
	root := shareFolder(t)
	want := filepath.Join(root, "CACHEDEV1_DATA/Music/华语")
	for _, address := range []string{"Music/华语", "/share/Music/华语", "/share/Music/华语/", " /Music/华语 ", `"/share/Music/华语"`,
		`\\NAS\Music\华语`, "smb://192.168.1.10/Music/华语", "/share/CACHEDEV1_DATA/Music/华语"} {
		if got, err := inside(address); err != nil || got != want {
			t.Errorf("%s: %s, %v", address, got, err)
		}
	}
	if got, err := inside("/share/“精选”"); err != nil || got != filepath.Join(root, "CACHEDEV1_DATA/“精选”") {
		t.Errorf("quotes in a name: %s, %v", got, err)
	}
	for _, address := range []string{"/share", "/", "", `\\NAS`} {
		if got, err := inside(address); err != nil || got != root {
			t.Errorf("%q: %s, %v", address, got, err)
		}
	}
	for _, address := range []string{"/share/没有", "/etc", "/share/etc", "/share/../../etc", "../etc"} {
		if got, err := inside(address); err == nil {
			t.Errorf("%s got out: %s", address, got)
		}
	}
}

func TestBrowseHidesTheDisks(t *testing.T) {
	root := shareFolder(t)
	names := func() []string {
		here, err := browse("/share")
		if err != nil {
			t.Fatal(err)
		}
		return here["folders"].([]string)
	}
	if got := names(); !slices.Equal(got, []string{"Music", "external", "“精选”"}) {
		t.Error(got)
	}
	os.Remove(filepath.Join(root, "Music"))
	os.Remove(filepath.Join(root, "“精选”"))
	if got := names(); !slices.Equal(got, []string{"CACHEDEV1_DATA", "external"}) {
		t.Error("without links the disk is the only way in:", got)
	}
}
