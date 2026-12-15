package logging

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// JITSU-302: no log call or error may be handed a configuration or a credential. A configuration holds the credentials of
// the user's databases and APIs; logs go to places with a wider audience than the code that wrote them. The check parses
// every non-test Go file under bulker/ (not vendor or node_modules) and looks at the arguments of the calls that log or
// build an error message.
//
// WHAT A GREEN RUN MEANS, AND WHAT IT DOES NOT. It means that no call named in loggingCalls was handed an argument whose name is in
// deniedNames, or ends in config or cfg, outside the exemptions in `allowed`. It does NOT mean that no configuration reaches a log.
// It does not see:
//   - other sinks: errorj wraps, ResponseError, the builtin panic, and the sidecar's own s.log and s.panic;
//   - a value that is renamed first (`x := cfg; log.Errorf("%v", x)`), formatted first (`msg := fmt.Sprintf("%v", cfg)`), or reached
//     through a name that is not on the list, such as a struct field called Settings;
//   - any call whose name is not in loggingCalls.
// A file that cannot be read or parsed is not skipped: it fails the test, because it was not checked. TestKnownBlindSpots below pins the
// list above, so this comment cannot drift from what the scanner does. A longer-term fix is a type for configuration and secret values that
// redacts itself when printed, which makes `%+v` safe by construction.

// logging and error-building calls: their arguments end up in a log or in an error that is logged
var loggingCalls = map[string]bool{
	"Infof": true, "Errorf": true, "Warnf": true, "Debugf": true, "Printf": true, "Fatalf": true, "Panicf": true,
	"Info": true, "Error": true, "Warn": true, "Debug": true, "Fatal": true, "Println": true, "SystemErrorf": true,
	"SystemError": true, "NewError": true,
}

// compared in lower case: names that stand for a configuration or a credential
var deniedNames = map[string]bool{
	"cfg": true, "config": true, "conf": true, "destinationconfig": true, "dstcfg": true, "sourceconfig": true,
	"streamconfig": true, "creds": true, "credentials": true, "password": true, "passwd": true, "secret": true,
	"secretkey": true, "token": true, "accesstoken": true, "refreshtoken": true, "apikey": true, "privatekey": true,
	"authorization": true, "authtoken": true, "sasl": true,
	// a connection URL can carry a password or a token: redis://:password@host. What a log may say about one is utils.RedactedURL(url).
	"configsource": true, "cfgsource": true, "redisurl": true, "dburl": true, "databaseurl": true, "connectionstring": true, "dsn": true,
}

// where a call deliberately names one of the above, with the reason. `verb` is the format verb the argument must have:
// "T" prints the type of a value and never the value, so an exemption for a configuration is only valid with it. An empty
// verb allows any, for a name that is not a credential at all.
type allowance struct{ reason, verb string }

var allowed = map[string]allowance{
	"jitsubase/utils/objects.go:cfg":                                                {"%T prints the type of the value, not the value", "T"},
	"operator/operator.go:tscConfig":                                                {"pod topology spread constraints: scheduling settings, no credentials", ""},
	"operator/operator.go:resourcesConfig":                                          {"pod resource requests and limits: no credentials", ""},
	"bulkerlib/implementations/sql/testcontainers/pg_container.go:connectionString": {"a throwaway test container: its password is the constant \"test\"", ""},
}

func isAllowed(rel string, f finding) bool {
	a, ok := allowed[rel+":"+f.name]
	return ok && (a.verb == "" || a.verb == f.verb)
}

// formatVerbs lists the verb of every argument that a printf-style format consumes, in order ("%+v" is "v", "%%" consumes
// none, "%*d" consumes two). It gives up (nil) on explicit argument indexes, which the exemptions cannot rely on.
func formatVerbs(format string) []string {
	var verbs []string
	for i := 0; i < len(format); i++ {
		if format[i] != '%' {
			continue
		}
		i++
		if i < len(format) && format[i] == '%' {
			continue
		}
		for i < len(format) && strings.IndexByte("+-# 0123456789.*[", format[i]) >= 0 {
			switch format[i] {
			case '[':
				return nil
			case '*':
				verbs = append(verbs, "*")
			}
			i++
		}
		if i < len(format) {
			verbs = append(verbs, string(format[i]))
		}
	}
	return verbs
}

// isDeniedName: the exact names above, and any name that ends in config or cfg (connectionConfig, serviceCfg, rawConfig)
func isDeniedName(name string) bool {
	lower := strings.ToLower(name)
	return deniedNames[lower] || strings.HasSuffix(lower, "config") || strings.HasSuffix(lower, "cfg") || strings.HasSuffix(lower, "redisurl")
}

type finding struct {
	file string
	line int
	name string
	verb string // the format verb of the argument, when the call is printf-style with a literal format
}

func inspectArgs(e ast.Expr, names *[]string) {
	switch v := e.(type) {
	case *ast.BasicLit:
		return // text is not a value
	case *ast.Ident:
		*names = append(*names, v.Name)
	case *ast.SelectorExpr:
		// the value is the last name: `cfg.Port` is a port, `r.cfg` is a configuration
		*names = append(*names, v.Sel.Name)
	case *ast.CallExpr:
		if id, ok := v.Fun.(*ast.Ident); ok && (id.Name == "len" || id.Name == "cap" || id.Name == "RedactedURL") {
			return // a size cannot leak the value, and RedactedURL keeps only where a URL points
		}
		if sel, ok := v.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "RedactedURL" {
			return // utils.RedactedURL(url): the host and the path, no user info, no query
		}
		if sel, ok := v.Fun.(*ast.SelectorExpr); ok {
			if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "maps" && sel.Sel.Name == "Keys" {
				return // the names of the keys, not the values
			}
			// MapNVL(config, "id", ...) reads one named field: only the fields that are not secrets are accepted. That exempts the map and the
			// key. The fallback is printed when the field is absent, so it is still inspected.
			if sel.Sel.Name == "MapNVL" && len(v.Args) >= 2 {
				if lit, ok := v.Args[1].(*ast.BasicLit); ok && (lit.Value == `"id"` || lit.Value == `"destinationType"`) {
					for _, fallback := range v.Args[2:] {
						inspectArgs(fallback, names)
					}
					return
				}
			}
		}
		for _, a := range v.Args {
			inspectArgs(a, names)
		}
	case *ast.UnaryExpr:
		inspectArgs(v.X, names)
	case *ast.StarExpr:
		inspectArgs(v.X, names)
	case *ast.ParenExpr:
		inspectArgs(v.X, names)
	case *ast.IndexExpr:
		inspectArgs(v.X, names)
	case *ast.SliceExpr:
		// a slice prints the text of its operand: connectionConfig[:] is the configuration
		inspectArgs(v.X, names)
	case *ast.TypeAssertExpr:
		// an assertion keeps the value: cfg.(map[string]any) is the configuration
		inspectArgs(v.X, names)
	case *ast.CompositeLit:
		// a literal carries its elements: []any{cfg} and map[string]any{"c": cfg} print the configuration. For a key-value pair the value is what is
		// printed, and so is the key of a MAP (Go prints both); the key of a struct literal is a field name, not a value. A named map type is not known
		// here (see TestKnownBlindSpots).
		_, isMap := v.Type.(*ast.MapType)
		for _, elt := range v.Elts {
			if kv, ok := elt.(*ast.KeyValueExpr); ok {
				if isMap {
					inspectArgs(kv.Key, names)
				}
				inspectArgs(kv.Value, names)
			} else {
				inspectArgs(elt, names)
			}
		}
	case *ast.BinaryExpr:
		inspectArgs(v.X, names)
		inspectArgs(v.Y, names)
	}
}

// isPlainName reports an argument that is one value named by an identifier or a selector (cfg, r.cfg), possibly parenthesized or dereferenced.
func isPlainName(e ast.Expr) bool {
	switch v := e.(type) {
	case *ast.Ident, *ast.SelectorExpr:
		return true
	case *ast.ParenExpr:
		return isPlainName(v.X)
	case *ast.StarExpr:
		return isPlainName(v.X)
	}
	return false
}

// findSecretsInLogCalls returns the logging calls of the given source whose arguments are a denied name
func findSecretsInLogCalls(fileName, src string) ([]finding, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, fileName, src, 0)
	if err != nil {
		return nil, err
	}
	var out []finding
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || !loggingCalls[sel.Sel.Name] {
			return true
		}
		var verbs []string
		printf := strings.HasSuffix(sel.Sel.Name, "f") || sel.Sel.Name == "NewError"
		if printf && len(call.Args) > 0 {
			if lit, ok := call.Args[0].(*ast.BasicLit); ok && lit.Kind == token.STRING {
				if format, uerr := strconv.Unquote(lit.Value); uerr == nil {
					verbs = formatVerbs(format)
				}
			}
		}
		for i, a := range call.Args {
			var names []string
			inspectArgs(a, &names)
			verb := ""
			// The verb of an argument is known only when the argument IS the name (cfg, r.cfg), is not the slice of a spread (args...), and a format said which
			// verb it gets. An argument that holds several values (a composite, a nested call, a spread slice) has no single verb: the %T of `[]any{x, cfg}...`
			// belongs to x, and cfg is formatted with the next verb. With no verb established, an exemption that is for the type only does not apply.
			spread := call.Ellipsis.IsValid() && i == len(call.Args)-1
			if printf && i >= 1 && i-1 < len(verbs) && isPlainName(a) && !spread {
				verb = verbs[i-1]
			}
			for _, name := range names {
				if isDeniedName(name) {
					out = append(out, finding{fileName, fset.Position(call.Pos()).Line, name, verb})
				}
			}
		}
		return true
	})
	return out, nil
}

func TestCheckerFindsAConfigInALogCall(t *testing.T) {
	for _, tc := range []struct{ code, name string }{
		{`func f(){ base.Debugf("parsed %s: %+v", id, cfg) }`, "cfg"},
		{`func f(){ return fmt.Errorf("no credentials in %+v", cfg) }`, "cfg"},
		{`func f(){ r.Errorf("failed: %s: %v", id, config, err) }`, "config"},
		{`func f(){ rcs.Debugf("parsed %s.", id, dstCfg) }`, "dstCfg"},
		{`func f(){ log.Infof("x %v", r.destinationConfig) }`, "destinationConfig"},
		{`func f(){ log.Warnf("x %v", *cfg) }`, "cfg"},
		{`func f(){ log.Infof("x %s", fmt.Sprint(password)) }`, "password"},
		{`func f(){ log.Infof("x %v", maps.Values(cfg)) }`, "cfg"},
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, "credentials", "")) }`, "destinationConfig"},
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, key, "")) }`, "destinationConfig"},
		// the exemption is for the lookup of a metadata field; what is given as the fallback is printed when the field is absent
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, "id", destinationConfig["password"])) }`, "destinationConfig"},
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, "destinationType", cfg)) }`, "cfg"},
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, "id", password)) }`, "password"},
		{`func f(){ log.Infof("x %v", utils.MapNVL(destinationConfig, "id", utils.MapNVL(destinationConfig, "credentials", ""))) }`, "destinationConfig"},
		// a slice of a configuration prints the same text as the configuration (review of 7 Dec 2026)
		{`func f(){ log.Infof("x %s", connectionConfig[:]) }`, "connectionConfig"},
		{`func f(){ log.Infof("x %s", cfg[10:20]) }`, "cfg"},
		{`func f(){ log.Infof("x %s", string(rawConfig[:n])) }`, "rawConfig"},
		// a type assertion keeps the value, and a composite literal carries its elements: both print the configuration (review of 7 Dec 2026)
		{`func f(){ log.Debugf("%+v", cfg.(map[string]any)) }`, "cfg"},
		{`func f(){ log.Infof("x %v", []any{cfg}) }`, "cfg"},
		{`func f(){ log.Infof("x %v", map[string]any{"c": cfg}) }`, "cfg"},
		{`func f(){ log.Infof("x %v", struct{ C any }{C: cfg}) }`, "cfg"},
		// a connection URL can carry a password: redis://:password@host (found 7 Dec 2026 in three "Creating ... with redisURL" debug lines)
		{`func f(){ base.Debugf("Creating X with redisURL: %s", redisURL) }`, "redisURL"},
		{`func f(){ base.Debugf("Creating X: %s", config.RedisURL) }`, "RedisURL"},
		{`func f(){ base.Debugf("Creating X: %s", appconfig.ConfigSource) }`, "ConfigSource"},
		{`func f(){ base.Debugf("Creating X: %s", redisUrl) }`, "redisUrl"},
		{`func f(){ return fmt.Errorf("error while init: %s: %v", cfgSource, err) }`, "cfgSource"},
		{`func f(){ base.Debugf("Creating X: %s", utils.RedactedURL(redisURL), password) }`, "password"},
		// Go prints the keys of a map along with its values (review of 7 Dec 2026)
		{`func f(){ log.Infof("%v", map[string]bool{token: true}) }`, "token"},
		{`func f(){ log.Infof("%v", map[any]string{cfg: "x"}) }`, "cfg"},
	} {
		got, err := findSecretsInLogCalls("x.go", "package p\n"+tc.code)
		if err != nil || len(got) == 0 || got[0].name != tc.name {
			t.Errorf("%s: expected to find %q, got %v (err %v)", tc.code, tc.name, got, err)
		}
	}
}

// a name that ends in config or cfg stands for a configuration, whatever comes before it: the first list had only the exact names
func TestCheckerFindsAnyNameThatEndsInConfig(t *testing.T) {
	for _, tc := range []struct{ code, name string }{
		{`func f(){ r.Errorf("failed to parse config for %s: %s: %v", id, connectionConfig, err) }`, "connectionConfig"},
		{`func f(){ log.Infof("x %v", appConfig) }`, "appConfig"},
		{`func f(){ log.Infof("x %v", s.serviceCfg) }`, "serviceCfg"},
		{`func f(){ log.Infof("x %v", rawConfig) }`, "rawConfig"},
	} {
		got, err := findSecretsInLogCalls("x.go", "package p\n"+tc.code)
		if err != nil || len(got) == 0 || got[0].name != tc.name {
			t.Errorf("%s: expected to find %q, got %v (err %v)", tc.code, tc.name, got, err)
		}
	}
}

func TestCheckerLeavesAloneWhatCannotLeak(t *testing.T) {
	for _, code := range []string{
		`func f(){ log.Infof("the config is loaded") }`,
		`func f(){ log.Infof("port %d", cfg.Port) }`,
		`func f(){ log.Infof("%d keys", len(cfg)) }`,
		`func f(){ x.Push(config) }`,
		`func f(){ log.Infof("%s %v", utils.MapNVL(destinationConfig, "id", ""), utils.MapNVL(destinationConfig, "destinationType", "")) }`,
		`func f(){ log.Infof("keys: %v", slices.Sorted(maps.Keys(cfg))) }`,
		`func f(){ log.Infof("name %s", id) }`,
		// what a log may say about a connection URL: where it points
		`func f(){ base.Debugf("Creating X with redisURL: %s", utils.RedactedURL(redisURL)) }`,
		`func f(){ base.Debugf("Creating X: %s", RedactedURL(appconfig.ConfigSource)) }`,
		// the label of a struct literal is a field name, not a value
		`func f(){ log.Infof("x %v", struct{ Password string }{Password: "x"}) }`,
		`func f(){ log.Infof("x %v", map[string]string{"password": "x"}) }`,
	} {
		if got, err := findSecretsInLogCalls("x.go", "package p\n"+code); err != nil || len(got) != 0 {
			t.Errorf("%s: expected nothing, got %v (err %v)", code, got, err)
		}
	}
}

// scanTree runs the check over the non-test Go files under root. It returns the problems it found, how many files it read AND parsed, and the files it
// could not read or parse: those were not checked at all, which the caller must not take as clean.
func scanTree(root string) (problems []string, parsed int, unscanned []string) {
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			rel, _ := filepath.Rel(root, path)
			unscanned = append(unscanned, rel)
			return nil
		}
		if d.IsDir() && (d.Name() == "vendor" || d.Name() == "node_modules" || d.Name() == ".git") {
			return filepath.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		src, rerr := os.ReadFile(path)
		if rerr != nil {
			unscanned = append(unscanned, rel)
			return nil
		}
		found, perr := findSecretsInLogCalls(rel, string(src))
		if perr != nil {
			unscanned = append(unscanned, rel)
			return nil
		}
		parsed++
		for _, f := range found {
			if isAllowed(rel, f) {
				continue
			}
			problems = append(problems, rel+":"+strconv.Itoa(f.line)+" passes \""+f.name+"\" to a log or error call")
		}
		return nil
	})
	sort.Strings(problems)
	sort.Strings(unscanned)
	return problems, parsed, unscanned
}

func TestNoLogCallIsHandedAConfigOrACredential(t *testing.T) {
	root, _ := filepath.Abs("../..") // bulker/
	problems, parsed, unscanned := scanTree(root)
	if parsed < 200 {
		t.Fatalf("the check scanned only %d files: the root is wrong", parsed)
	}
	for _, f := range unscanned {
		t.Errorf("%s could not be read or parsed, so it was not checked", f)
	}
	for _, p := range problems {
		t.Error(p)
	}
}

func TestFormatVerbs(t *testing.T) {
	for format, want := range map[string]string{
		"a %T b %+v c %s": "T v s",
		"100%% of %d":     "d",
		"%5.2f and %-8s":  "f s",
		"%*d":             "* d",
		"no verbs":        "",
		"%[2]d %[1]d":     "(gave up)",
	} {
		got := strings.Join(formatVerbs(format), " ")
		if want == "(gave up)" {
			if formatVerbs(format) != nil {
				t.Errorf("%q: expected to give up, got %v", format, got)
			}
			continue
		}
		if got != want {
			t.Errorf("%q: expected %q, got %q", format, want, got)
		}
	}
}

// the exemption of `cfg` in utils/objects.go is for the type only: formatting the value there would log the configuration
func TestAnExemptionForAConfigHoldsOnlyForTheTypeVerb(t *testing.T) {
	verbOf := func(code string) string {
		got, err := findSecretsInLogCalls("jitsubase/utils/objects.go", "package p\n"+code)
		if err != nil || len(got) != 1 {
			t.Fatalf("%s: expected one finding, got %v (err %v)", code, got, err)
		}
		return got[0].verb
	}
	if v := verbOf(`func f(){ _ = fmt.Errorf("can't parse object from type: %T", cfg) }`); v != "T" {
		t.Errorf("expected verb T, got %q", v)
	}
	allowedAsIs := func(code string) bool {
		got, _ := findSecretsInLogCalls("jitsubase/utils/objects.go", "package p\n"+code)
		return len(got) == 1 && isAllowed("jitsubase/utils/objects.go", got[0])
	}
	if !allowedAsIs(`func f(){ _ = fmt.Errorf("can't parse object from type: %T", cfg) }`) {
		t.Errorf("%%T must stay allowed")
	}
	for _, code := range []string{
		`func f(){ _ = fmt.Errorf("can't parse object from type: %+v", cfg) }`,
		`func f(){ _ = fmt.Errorf("can't parse object from type: %v", cfg) }`,
		`func f(){ _ = fmt.Errorf("can't parse %s: %T", cfg, x) }`, // the %T belongs to x, cfg is formatted with %s
		`func f(){ log.Error(cfg) }`,                               // no format at all
		// An argument that holds several values (a composite, a nested call, a slice spread with ...) has no single verb: the %T belongs to the first value of
		// the slice, and cfg is the second, formatted with %v (review of 15 Dec 2026). A verb the scanner cannot establish for the name itself is no exemption.
		`func f(){ _ = fmt.Errorf("can't parse %T %v", []any{x, cfg}...) }`,
		`func f(){ _ = fmt.Errorf("can't parse object from type: %T", wrap(x, cfg)) }`,
		`func f(){ _ = fmt.Errorf("can't parse object from type: %T", []any{cfg}) }`,
	} {
		if allowedAsIs(code) {
			t.Errorf("%s must NOT be allowed", code)
		}
	}
	if isAllowed("other/file.go", finding{name: "cfg", verb: "T"}) {
		t.Errorf("the exemption is for one file only")
	}
}

func TestScanTreeReportsWhatItCouldNotCheck(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, src string) {
		t.Helper()
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(src), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("leak.go", "package p\nfunc f(){ log.Errorf(\"x %v\", cfg) }\n")
	write("broken.go", "package p\nfunc f( {\n")
	write("fine.go", "package p\nfunc g(){}\n")
	write("leak_test.go", "package p\nfunc f(){ log.Errorf(\"x %v\", cfg) }\n") // test files are not scanned
	write("vendor/v.go", "package p\nfunc f( {\n")                              // neither is vendor

	problems, parsed, unscanned := scanTree(dir)

	if len(problems) != 1 || !strings.HasPrefix(problems[0], "leak.go:2 ") {
		t.Errorf("expected the one leak of leak.go, got %v", problems)
	}
	if parsed != 2 {
		t.Errorf("leak.go and fine.go were parsed, got %d", parsed)
	}
	if len(unscanned) != 1 || unscanned[0] != "broken.go" {
		t.Errorf("a file that does not parse must be reported, not skipped silently: %v", unscanned)
	}
}

// The things the scanner does not see, named in the comment at the top of this file. If one of them starts to be found, this test fails and the
// comment has to be updated with it.
func TestKnownBlindSpots(t *testing.T) {
	for name, code := range map[string]string{
		"the builtin panic":                     `func f(){ panic(cfg) }`,
		"the sidecar's own log":                 `func f(){ s.log(cfg) }`,
		"the sidecar's own panic":               `func f(){ s.panic(cfg) }`,
		"errorj wrap":                           `func f(){ _ = errorj.SaveOnStageError.Wrap(cfg, "x") }`,
		"ResponseError":                         `func f(){ _ = ResponseError(w, 500, "x", cfg) }`,
		"renamed first":                         `func f(){ x := cfg; log.Errorf("%v", x) }`,
		"formatted first":                       `func f(){ msg := fmt.Sprintf("%v", cfg); log.Errorf(msg) }`,
		"a field whose name is not on the list": `func f(){ log.Errorf("%v", s.Settings) }`,
		"a key of a named map type":             `func f(){ log.Errorf("%v", tokens{token: true}) }`,
	} {
		t.Run(name, func(t *testing.T) {
			got, err := findSecretsInLogCalls("x.go", "package p\n"+code)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != 0 {
				t.Errorf("the scanner now sees %q: update the comment at the top of this file, and the name of the CI job", name)
			}
		})
	}
}
