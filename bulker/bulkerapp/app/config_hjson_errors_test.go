package app

import (
	"strings"
	"testing"
	"time"

	"github.com/hjson/hjson-go/v4"
	"github.com/jitsucom/bulker/jitsubase/utils"
)

// JITSU-302, review of 7 Dec 2026. hjson.Unmarshal parses the text and then lets encoding/json fill the target, so an error of that second step comes out of the
// same call. Such an error can quote the rejected value (a *time.ParseError quotes the timestamp), and a value shaped like a location must not be read as the
// parser's. These tests run the REAL library, which is why they live here: bulkerapp requires hjson, jitsubase does not. The guard that decides by the type of the
// error is tested in jitsubase/utils with synthetic errors.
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
			got := utils.DescribeConfigError(utils.DecoderHJSON, err)
			if strings.ContainsAny(got, "0123456789") || strings.Contains(got, "syntax error at line") {
				t.Errorf("a number from the quoted value was echoed as a location: %q (error %q)", got, err.Error())
			}
		})
	}
	// a real syntax error keeps its position: hjson reports it where it gives up, the closing brace on line 4
	var out target
	err := hjson.Unmarshal([]byte("{\n  \"flag\": true,\n  oops oops\n}"), &out)
	if got := utils.DescribeConfigError(utils.DecoderHJSON, err); !strings.HasPrefix(got, "syntax error at line 4") {
		t.Errorf("a real syntax error should report its line, got %q (error %v)", got, err)
	}
}
