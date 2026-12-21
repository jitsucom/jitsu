package sql

import (
	"testing"

	bulker "github.com/jitsucom/bulker/bulkerlib"
)

func TestToSameCaseTransformer(t *testing.T) {
	if got := ToSameCaseTransformer(SnowflakeBulkerTypeId)("Orders"); got != "ORDERS" {
		t.Errorf("snowflake: %q, want ORDERS", got)
	}
	for _, typ := range []string{PostgresBulkerTypeId, "mysql", "clickhouse", "redshift"} {
		if got := ToSameCaseTransformer(typ)("Orders"); got != "orders" {
			t.Errorf("%s: %q, want orders", typ, got)
		}
	}
}

// A destination that is not an SQL adapter does not resolve table names: the names come back unchanged and ok is false,
// so the caller keeps comparing the configured names.
func TestResolvedTableLeavesNamesOfNonSQLDestinationsAlone(t *testing.T) {
	ns, table, ok := ResolvedTable(&bulker.DummyBulker{}, "Sales", "Orders", true)
	if ok || ns != "Sales" || table != "Orders" {
		t.Fatalf("got (%q, %q, %t), want (Sales, Orders, false)", ns, table, ok)
	}
}
