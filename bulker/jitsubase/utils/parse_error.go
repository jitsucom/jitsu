package utils

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/mitchellh/mapstructure"
)

// ConfigDecoder names the library that produced a parse error. The caller knows which one it called, so the description is chosen by that and never by
// guessing from the text of the error: that text quotes the input, and a value that contains "at line 99999,1" or "error(s) decoding" must not be able to
// steer the choice and be echoed back as a position.
type ConfigDecoder int

const (
	DecoderJSON ConfigDecoder = iota // jsoniter, encoding/json
	DecoderHJSON
	DecoderYAML
	DecoderMapstructure
)

const configErrorWithheld = "the configuration could not be parsed (details withheld)"

var (
	// hjson writes "<message> at line L,C >>> <window of the input>". The message comes first and holds fixed text and at most one character of the input,
	// so the FIRST position followed by the window marker is the parser's; a position inside the window never matches before it. Numbers of more than six
	// digits are not positions of a configuration and are not echoed.
	hjsonPosition = regexp.MustCompile(`^[^\n]*? at line (\d{1,6}),(\d{1,6}) >>> `)
	// jsoniter's marker for a failure. Its number counts from the start of the quoted snippet, so it is never reported.
	jsonBytePosition = regexp.MustCompile(`error found in #\d+ byte of`)
	// yaml writes "yaml: line N: ..." or "yaml: unmarshal errors:\n  line N: ...", with the line at the very start
	yamlPosition = regexp.MustCompile(`^yaml: (?:unmarshal errors:\n\s+)?line (\d{1,6}):`)
	// names the program puts in a typed error: Go field paths and types, never anything from the input
	safeGoName = regexp.MustCompile(`^[A-Za-z0-9_.\[\]*\-]{1,100}$`)
)

// isDecodeStepError reports an error that comes from filling a value (encoding/json and the parsers it calls) and not from parsing the text of the document:
// those quote the value that did not fit.
func isDecodeStepError(err error) bool {
	var parseTime *time.ParseError
	var num *strconv.NumError
	var syntax *json.SyntaxError
	var typed *json.UnmarshalTypeError
	return errors.As(err, &parseTime) || errors.As(err, &num) || errors.As(err, &syntax) || errors.As(err, &typed)
}

// DescribeConfigError says what is wrong with a configuration that failed to parse without quoting any of it.
//
// A configuration holds credentials, and the text of the error of a decoder quotes its input: jsoniter prints the bytes around the failure,
// mapstructure prints the value that did not fit, yaml prints the scalar, HJSON prints a window of the text around the position. So the text of such an
// error is never logged or returned. What is reported comes from the place where its own decoder puts it: the line and column that HJSON and YAML report
// at the start of their messages, the number of failed fields that mapstructure holds in its error value, and, for a wrong-typed value that
// encoding/json reports with a typed error, the Go field path and the expected type (both come from the program). Anything else is a fixed phrase.
//
// Names of fields are NOT taken from the text of a decoding error: the rejected value sits in the same text, so a value that is shaped like a field
// marker would be copied out as a "field name". The jsoniter byte number is not reported either: it counts from the start of the quoted snippet, not of
// the document, so it would point to the wrong place. jsoniter gives a syntax error and a value of the wrong type the same marker, so the phrase covers
// both.
func DescribeConfigError(decoder ConfigDecoder, err error) string {
	if err == nil {
		return ""
	}
	switch decoder {
	case DecoderMapstructure:
		var me *mapstructure.Error
		if errors.As(err, &me) && len(me.Errors) > 0 {
			return fmt.Sprintf("%d value(s) have an unexpected type (names and values withheld)", len(me.Errors))
		}
	case DecoderHJSON:
		// hjson.Unmarshal parses the text and then lets encoding/json fill the target, so an error of that second step comes out of the same call, and its text
		// quotes the value that was rejected. A position is read only from an error that is not one of those, decided by type and not by what the text says
		// (it is escaped today, but that is a detail of the library).
		if isDecodeStepError(err) {
			return configErrorWithheld
		}
		msg := err.Error()
		if m := hjsonPosition.FindStringSubmatch(msg); m != nil {
			return fmt.Sprintf("syntax error at line %s, column %s", m[1], m[2])
		}
		if strings.HasPrefix(msg, "End of input") {
			return "unexpected end of input"
		}
	case DecoderYAML:
		msg := err.Error()
		if m := yamlPosition.FindStringSubmatch(msg); m != nil {
			return fmt.Sprintf("invalid YAML at line %s", m[1])
		}
		if strings.HasPrefix(msg, "yaml:") {
			return "invalid YAML"
		}
	case DecoderJSON:
		var ute *json.UnmarshalTypeError
		if errors.As(err, &ute) && ute.Type != nil && safeGoName.MatchString(ute.Field) && safeGoName.MatchString(ute.Type.String()) {
			return fmt.Sprintf("invalid JSON: field %s expects type %s (the value is withheld)", ute.Field, ute.Type.String())
		}
		if jsonBytePosition.MatchString(err.Error()) {
			return "invalid JSON (a syntax error or a value of the wrong type; position withheld)"
		}
	}
	return configErrorWithheld
}
