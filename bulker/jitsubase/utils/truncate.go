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
	// The note is never longer than when every byte of s is dropped.
	cut := maxBytes - len(truncationNote(len(s)))
	if cut < 0 {
		cut = 0
	}
	// Step back to the start of a rune so the result stays valid UTF-8.
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	result := s[:cut] + truncationNote(len(s)-cut)
	if len(result) > maxBytes {
		// maxBytes is smaller than the note itself: keep what fits.
		return result[:maxBytes], true
	}
	return result, true
}

func truncationNote(dropped int) string {
	return fmt.Sprintf(" … [truncated %d bytes]", dropped)
}
