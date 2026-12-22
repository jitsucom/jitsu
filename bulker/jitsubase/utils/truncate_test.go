package utils

import (
	"fmt"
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
	if len(got) > 2048 {
		t.Fatalf("result is %d bytes, over the 2048-byte limit", len(got))
	}
	kept := strings.SplitN(got, " … [truncated ", 2)[0]
	if want := fmt.Sprintf(" … [truncated %d bytes]", len(s)-len(kept)); !strings.HasSuffix(got, want) {
		t.Fatalf("note does not match the dropped bytes: …%q", got[len(got)-40:])
	}
}

func TestTruncateUTF8IsIdempotent(t *testing.T) {
	s := strings.Repeat("z", 5_000_000) + "MARKER"
	once, _ := TruncateUTF8(s, 2048)
	twice, cut := TruncateUTF8(once, 2048)
	if cut || twice != once {
		t.Fatalf("second cut changed the value (cut=%v): %q -> %q", cut, once[len(once)-40:], twice[len(twice)-40:])
	}
	kept := strings.SplitN(once, " … [truncated ", 2)[0]
	if want := fmt.Sprintf(" … [truncated %d bytes]", len(s)-len(kept)); !strings.HasSuffix(once, want) {
		t.Fatalf("note %q does not match the %d bytes dropped", once[len(once)-40:], len(s)-len(kept))
	}
}

func TestTruncateUTF8WithALimitSmallerThanTheNote(t *testing.T) {
	for _, in := range []string{strings.Repeat("q", 100), strings.Repeat("é", 100), strings.Repeat("😀", 100)} {
		for limit := 0; limit <= 40; limit++ {
			got, cut := TruncateUTF8(in, limit)
			if !cut || len(got) > limit || !utf8.ValidString(got) {
				t.Fatalf("limit %d on %q…: cut=%v len=%d valid=%v", limit, in[:4], cut, len(got), utf8.ValidString(got))
			}
			if again, _ := TruncateUTF8(got, limit); again != got {
				t.Fatalf("limit %d: not idempotent: %q -> %q", limit, got, again)
			}
		}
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
		if len(got) > 2048 {
			t.Fatalf("rune %q: result is %d bytes, over the cap", r, len(got))
		}
	}
}

func TestTruncateUTF8IsCheapOnHugeInput(t *testing.T) {
	s := strings.Repeat("y", 50*1024*1024)
	start := time.Now()
	got, cut := TruncateUTF8(s, 2048)
	if !cut || len(got) > 2048 {
		t.Fatalf("cut=%v len=%d", cut, len(got))
	}
	if d := time.Since(start); d > 50*time.Millisecond {
		t.Fatalf("took %v on a 50 MB input", d)
	}
}
