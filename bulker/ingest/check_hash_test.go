package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/stretchr/testify/require"
)

// checkHash decides whether the secret of a write key matches the stored `${salt}.${hash}`. The hash is compared in
// constant time (appbase.SecureEqual), so a caller cannot find the hash out byte by byte from the time it takes.
func TestCheckHash(t *testing.T) {
	r := &Router{
		Router: &appbase.Router{Service: appbase.NewServiceBase("test")},
		config: &Config{GlobalHashSecrets: []string{"global-secret-1", "global-secret-2"}},
	}
	stored := func(secret, salt, global string) string { return salt + "." + hashApiKey(secret, salt, global) }

	// the right secret, hashed with any of the global secrets
	require.True(t, r.checkHash(stored("key-secret", "salt", "global-secret-1"), "key-secret"))
	require.True(t, r.checkHash(stored("key-secret", "salt", "global-secret-2"), "key-secret"))

	// wrong: another secret (same length, shorter, longer, empty), another salt, a global secret that is not configured
	hash := stored("key-secret", "salt", "global-secret-1")
	for _, wrong := range []string{"key-secreT", "key-secre", "key-secret1", "", "other"} {
		require.False(t, r.checkHash(hash, wrong), wrong)
	}
	require.False(t, r.checkHash("other-salt."+hashApiKey("key-secret", "salt", "global-secret-1"), "key-secret"))
	require.False(t, r.checkHash(stored("key-secret", "salt", "not-configured"), "key-secret"))

	// not in the format `${salt}.${hash}`
	require.False(t, r.checkHash("nodothere", "key-secret"))
	require.False(t, r.checkHash("", "key-secret"))
}

// The behaviour above is the same with a plain `==`, so on its own it cannot tell the two apart. This pins the call: checkHash
// must compare through appbase.SecureEqual and must not compare with == or != anywhere. It pins the call, not the property:
// that the time does not depend on the content is something no unit test can show.
func TestCheckHashComparesThroughSecureEqual(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "router.go", nil, 0)
	require.NoError(t, err)
	var fn *ast.FuncDecl
	for _, d := range file.Decls {
		if f, ok := d.(*ast.FuncDecl); ok && f.Name.Name == "checkHash" {
			fn = f
		}
	}
	require.NotNil(t, fn, "checkHash was not found in router.go")

	secureEqualCalls := 0
	var equalityTests []string
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.CallExpr:
			if sel, ok := x.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "SecureEqual" {
				if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "appbase" {
					secureEqualCalls++
				}
			}
		case *ast.BinaryExpr:
			if x.Op == token.EQL || x.Op == token.NEQ {
				equalityTests = append(equalityTests, fset.Position(x.Pos()).String())
			}
		}
		return true
	})
	require.Equal(t, 1, secureEqualCalls, "checkHash must compare the hash through appbase.SecureEqual")
	require.Empty(t, equalityTests, "checkHash must not compare with == or != (use appbase.SecureEqual)")
}
