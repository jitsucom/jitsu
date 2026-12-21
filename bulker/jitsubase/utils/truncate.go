package utils

import (
	"fmt"
	"unicode/utf8"
)

// TruncateUTF8 returns s cut to at most maxBytes bytes of content, on a UTF-8 rune boundary, followed by a note of
// how many bytes were dropped. The second result reports whether s was cut. It never converts the whole string to
// runes, so it stays cheap on very large inputs (connector output can be tens of megabytes).
func TruncateUTF8(s string, maxBytes int) (string, bool) {
	if maxBytes < 0 {
		maxBytes = 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	cut := maxBytes
	// Step back to the start of a rune so the result stays valid UTF-8.
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return fmt.Sprintf("%s … [truncated %d bytes]", s[:cut], len(s)-cut), true
}
