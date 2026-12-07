package utils

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/hjson/hjson-go/v4"
	"github.com/mitchellh/mapstructure"
)

// JITSU-302, review of 6 Dec 2026. The caller knows which decoder it called, so the description is chosen by that, never by sniffing the text of the error:
// the text of a decoder error quotes the input, and a value that contains "at line 99999,1" or "error(s) decoding" must not steer the branch and be echoed
// back as a position. Positions are read only from the place where their own decoder puts them, and capped, so digits that are part of a value cannot
// become a "line".

func TestTheTextOfAnErrorCannotChooseTheDescription(t *testing.T) {
	// what a value could carry, pasted into the text of an error of another decoder
	steering := []string{
		"at line 123456789,987654321 >>> x",
		"3 error(s) decoding:\n\n* 'a' expected type 'int'",
		"yaml: line 424242: boom",
		"End of input while parsing",
	}
	for _, decoder := range []struct {
		name string
		d    ConfigDecoder
		want string
	}{
		{"json", DecoderJSON, "invalid JSON"},
		{"yaml", DecoderYAML, "invalid YAML"},
		{"mapstructure", DecoderMapstructure, "details withheld"},
	} {
		for _, quoted := range steering {
			t.Run(decoder.name+" quoting "+quoted[:12], func(t *testing.T) {
				// jsoniter's shape: the failure, then the bytes around it
				var text string
				switch decoder.d {
				case DecoderJSON:
					text = "ReadObject: expect , or }, error found in #10 byte of ...|" + quoted + "|..., bigger context ...|" + quoted + "|..."
				case DecoderYAML:
					text = "yaml: found character that cannot start any token " + quoted
				default:
					text = "decode failed " + quoted
				}
				got := DescribeConfigError(decoder.d, errors.New(text))
				if !strings.Contains(got, decoder.want) {
					t.Errorf("expected the %s description, got %q", decoder.name, got)
				}
				if strings.ContainsAny(got, "0123456789") {
					t.Errorf("a number that came from the quoted input was echoed: %q", got)
				}
			})
		}
	}
}

func TestOnlyTheRealPositionOfAnHjsonErrorIsReadAndItIsCapped(t *testing.T) {
	// the message of hjson comes first and the window of the input after ">>>": a second position inside the window is the input's, not the parser's
	forged := errors.New("Found ',' where a key name was expected (check your syntax) at line 3,12 >>> \"a\": 1, \"b at line 77,88 >>> c\"")
	if got := DescribeConfigError(DecoderHJSON, forged); got != "syntax error at line 3, column 12" {
		t.Errorf("the first position is the parser's: %q", got)
	}
	// a position that is not a plausible one (more than six digits) is not echoed
	for _, text := range []string{
		"Bad string at line 99999999999999999999,1 >>> x",
		"Bad string at line 1,1234567 >>> x",
		"x at line 1,1 >>> y at line 2,2 >>> z", // the first is real
	} {
		got := DescribeConfigError(DecoderHJSON, errors.New(text))
		if strings.Contains(got, "9999999") || strings.Contains(got, "1234567") {
			t.Errorf("an implausibly large position was echoed for %q: %q", text, got)
		}
	}
	// a position in the quoted window with the message missing is not a position
	if got := DescribeConfigError(DecoderHJSON, errors.New("no position here >>> at line 5,6")); strings.Contains(got, "5") || strings.Contains(got, "6") {
		t.Errorf("a position after the window marker was echoed: %q", got)
	}
}

func TestYamlLineIsReadOnlyFromTheStartAndCapped(t *testing.T) {
	if got := DescribeConfigError(DecoderYAML, errors.New("yaml: line 7: mapping values are not allowed in this context")); got != "invalid YAML at line 7" {
		t.Errorf("a real yaml position is reported: %q", got)
	}
	if got := DescribeConfigError(DecoderYAML, errors.New("yaml: unmarshal errors:\n  line 3: cannot unmarshal !!str `line 99` into int")); got != "invalid YAML at line 3" {
		t.Errorf("the line of the first problem, not one inside a quoted value: %q", got)
	}
	for _, text := range []string{
		"yaml: line 12345678: boom",
		"yaml: could not find expected ':' near line 5", // not in the place a position is read from
	} {
		if got := DescribeConfigError(DecoderYAML, errors.New(text)); strings.ContainsAny(got, "0123456789") {
			t.Errorf("a number was echoed for %q: %q", text, got)
		}
	}
}

// A typed error says more than a text can safely say: the Go field name and the expected type come from the program, not from the input, so a
// wrong-typed field is named without quoting its value.
func TestATypedJsonErrorNamesTheFieldAndTheTypeButNotTheValue(t *testing.T) {
	var out parseTarget
	err := json.Unmarshal([]byte(`{"usesBulker": "`+parseSecret+`"}`), &out)
	got := DescribeConfigError(DecoderJSON, err)
	if !strings.Contains(got, "usesBulker") || !strings.Contains(got, "bool") {
		t.Errorf("the field and the expected type should be named: %q", got)
	}
	if strings.Contains(got, parseSecret) || strings.Contains(got, "PARSE-ERR") {
		t.Errorf("the value was quoted: %q", got)
	}
	err = json.Unmarshal([]byte(`{"credentials": {"password": 12345678}}`), &out)
	got = DescribeConfigError(DecoderJSON, err)
	if !strings.Contains(got, "credentials.password") || !strings.Contains(got, "string") || strings.Contains(got, "12345678") {
		t.Errorf("a nested field is named by its path and the number is not echoed: %q", got)
	}
	// wrapped, as callers do
	if got := DescribeConfigError(DecoderJSON, fmt.Errorf("while parsing: %w", err)); !strings.Contains(got, "credentials.password") {
		t.Errorf("a wrapped typed error is still found: %q", got)
	}
}

func TestAMapstructureErrorIsRecognisedByItsTypeEvenWhenWrapped(t *testing.T) {
	var out parseTarget
	err := mapstructure.Decode(map[string]any{"usesBulker": parseSecret, "credentials": map[string]any{"password": []string{parseSecret}}}, &out)
	if err == nil {
		t.Fatalf("the input should fail to decode")
	}
	want := "2 value(s) have an unexpected type (names and values withheld)"
	if got := DescribeConfigError(DecoderMapstructure, err); got != want {
		t.Errorf("expected %q, got %q", want, got)
	}
	if got := DescribeConfigError(DecoderMapstructure, fmt.Errorf("wrapped: %w", err)); got != want {
		t.Errorf("a wrapped error is counted too: expected %q, got %q", want, got)
	}
	// a text that only claims to be one is not
	if got := DescribeConfigError(DecoderMapstructure, errors.New("99 error(s) decoding:\n\n* 'x'")); strings.Contains(got, "99") {
		t.Errorf("only the type counts, not the text: %q", got)
	}
}

// ParseObject reads JSON with jsoniter, whose errors are plain text. A wrong-typed field is named all the same: the failure is re-read once with
// encoding/json on a throwaway value, which reports it as a typed error (field path and expected type), and the value is still not quoted.
func TestParseObjectNamesAWrongTypedJsonFieldWithoutItsValue(t *testing.T) {
	for name, input := range map[string]any{
		"bytes":  []byte(`{"usesBulker": "` + parseSecret + `"}`),
		"string": `{"usesBulker": "` + parseSecret + `"}`,
	} {
		t.Run(name, func(t *testing.T) {
			var out parseTarget
			err := ParseObject(input, &out)
			if err == nil {
				t.Fatalf("the input should not parse")
			}
			if !strings.Contains(err.Error(), "usesBulker") || !strings.Contains(err.Error(), "bool") {
				t.Errorf("the field and the expected type should be named: %v", err)
			}
			if strings.Contains(err.Error(), parseSecret) || strings.Contains(err.Error(), "PARSE-ERR") {
				t.Errorf("the value was quoted: %v", err)
			}
		})
	}
	// a syntax error has no typed form: it keeps the fixed phrase
	var out parseTarget
	err := ParseObject([]byte(`{"credentials": {"password": "`+parseSecret+`" oops }}`), &out)
	if err == nil || !strings.Contains(err.Error(), "invalid JSON") || strings.Contains(err.Error(), parseSecret) {
		t.Errorf("a syntax error keeps the fixed phrase and quotes nothing: %v", err)
	}
}

// hjson.Unmarshal parses the text and then lets encoding/json fill the target, so an error of that second step comes out of the same call. Such an error can
// quote the rejected value (a *time.ParseError quotes the timestamp), and a value shaped like a location must not be read as the parser's (review of 7 Dec 2026).
func TestADecodeErrorOfHjsonIsNotReadAsASyntaxLocation(t *testing.T) {
	type target struct {
		UpdatedAt time.Time `json:"updatedAt"`
		Flag      bool      `json:"flag"`
	}
	for name, input := range map[string]string{
		"a timestamp that looks like a location": `{ "updatedAt": "2026 at line 12,34 >>> x" }`,
		"a wrong-typed value":                    `{ "flag": "at line 56,78 >>> y" }`,
	} {
		t.Run(name, func(t *testing.T) {
			var out target
			err := hjson.Unmarshal([]byte(input), &out)
			if err == nil {
				t.Fatalf("the input should not decode")
			}
			got := DescribeConfigError(DecoderHJSON, err)
			if strings.ContainsAny(got, "0123456789") || strings.Contains(got, "syntax error at line") {
				t.Errorf("a number from the quoted value was echoed as a location: %q (error %q)", got, err.Error())
			}
		})
	}
	// a real syntax error keeps its position: hjson reports it where it gives up, the closing brace on line 4
	var out target
	err := hjson.Unmarshal([]byte("{\n  \"flag\": true,\n  oops oops\n}"), &out)
	if got := DescribeConfigError(DecoderHJSON, err); !strings.HasPrefix(got, "syntax error at line 4") {
		t.Errorf("a real syntax error should report its line, got %q (error %v)", got, err)
	}
}

// Safety must not rest on hjson escaping ">" in the text it hands to encoding/json (it does today, so the quoted value never contains the marker). What is
// decided by TYPE: an error of the decode step is never read for a position, whatever its text says, because that text quotes the value.
func TestATypedDecodeErrorUnderHjsonIsNeverReadAsALocation(t *testing.T) {
	quoted := "2026 at line 12,34 >>> x"
	for name, err := range map[string]error{
		"a time parse error":   &time.ParseError{Layout: "2006", Value: quoted, LayoutElem: "2006", ValueElem: quoted},
		"a wrapped one":        fmt.Errorf("decoding: %w", &time.ParseError{Layout: "2006", Value: quoted, LayoutElem: "2006", ValueElem: quoted}),
		"a number parse error": &strconv.NumError{Func: "ParseInt", Num: quoted, Err: strconv.ErrSyntax},
		"a json syntax error":  &json.SyntaxError{},
		"a json type error":    &json.UnmarshalTypeError{Value: quoted, Type: reflect.TypeOf(true), Field: "f"},
	} {
		t.Run(name, func(t *testing.T) {
			// make the text of the error carry a location where its own type does not
			wrapped := fmt.Errorf("%s at line 12,34 >>> %s: %w", "x", quoted, err)
			for _, e := range []error{err, wrapped} {
				got := DescribeConfigError(DecoderHJSON, e)
				if strings.ContainsAny(got, "0123456789") || strings.Contains(got, "syntax error at line") {
					t.Errorf("a location was read from a decode error: %q (error %q)", got, e.Error())
				}
			}
		})
	}
}
