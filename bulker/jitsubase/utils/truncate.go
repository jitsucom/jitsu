package utils

import (
	"fmt"
	"unicode/utf8"
)

// TruncateUTF8 returns s cut on a UTF-8 rune boundary and followed by a note of how many bytes were dropped, so that
// the whole result, note included, is at most maxBytes bytes. Applying it again to its own result changes nothing,
// so a value bounded on write and bounded again on read keeps its original count. The second result reports whether
// s was cut. It never converts the whole string to runes, so it stays cheap on very large inputs.
func TruncateUTF8(s string, maxBytes int) (string, bool) {
	if maxBytes < 0 {
		maxBytes = 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	// The note is never longer than when every byte of s is dropped. If even that cannot fit, cut the text alone.
	if len(truncationNote(len(s))) > maxBytes {
		return s[:runeStartAtOrBefore(s, maxBytes)], true
	}
	cut := runeStartAtOrBefore(s, maxBytes-len(truncationNote(len(s))))
	return s[:cut] + truncationNote(len(s)-cut), true
}

// runeStartAtOrBefore steps n back to the start of a rune, so s[:n] stays valid UTF-8. Requires n < len(s).
func runeStartAtOrBefore(s string, n int) int {
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return n
}

func truncationNote(dropped int) string {
	return fmt.Sprintf(" … [truncated %d bytes]", dropped)
}
