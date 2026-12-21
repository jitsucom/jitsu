package utils

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestTruncateUTF8LeavesShortTextUnchanged(t *testing.T) {
	for _, s := range []string{"", "invalid credentials", strings.Repeat("a", 2048)} {
		got, cut := TruncateUTF8(s, 2048)
		if got != s || cut {
			t.Fatalf("len %d: got len %d cut=%v, want unchanged", len(s), len(got), cut)
		}
	}
}

func TestTruncateUTF8CutsLongTextAndDropsTheTail(t *testing.T) {
	s := strings.Repeat("x", 3000) + "MARKER"
	got, cut := TruncateUTF8(s, 2048)
	if !cut {
		t.Fatal("expected a cut")
	}
	if strings.Contains(got, "MARKER") {
		t.Fatal("text past the cap survived")
	}
	if !strings.HasPrefix(got, strings.Repeat("x", 2048)) || !strings.HasSuffix(got, "[truncated 958 bytes]") {
		t.Fatalf("unexpected result: …%q", got[len(got)-40:])
	}
}

func TestTruncateUTF8KeepsValidUTF8AtTheBoundary(t *testing.T) {
	// "é" is 2 bytes and "😀" is 4: put a multi-byte rune across the cut.
	for _, r := range []string{"é", "😀"} {
		s := strings.Repeat("a", 2047) + strings.Repeat(r, 10)
		got, cut := TruncateUTF8(s, 2048)
		if !cut || !utf8.ValidString(got) {
			t.Fatalf("rune %q: cut=%v valid=%v", r, cut, utf8.ValidString(got))
		}
		if body := strings.SplitN(got, " … [truncated", 2)[0]; len(body) > 2048 {
			t.Fatalf("rune %q: kept %d bytes, over the cap", r, len(body))
		}
	}
}

func TestTruncateUTF8IsCheapOnHugeInput(t *testing.T) {
	s := strings.Repeat("y", 50*1024*1024)
	start := time.Now()
	got, cut := TruncateUTF8(s, 2048)
	if !cut || len(got) > 2048+64 {
		t.Fatalf("cut=%v len=%d", cut, len(got))
	}
	if d := time.Since(start); d > 50*time.Millisecond {
		t.Fatalf("took %v on a 50 MB input", d)
	}
}
