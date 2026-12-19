package main

import (
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
)

func TestFunctionsPublicKeyTriggersReconciliation(t *testing.T) {
	config := &Config{FunctionsServerImage: "same-image"}
	initial := config.CalculateOperatorConfigHash()
	config.FunctionsServerPublicKey = "first-public-key"
	first := config.CalculateOperatorConfigHash()
	config.FunctionsServerPublicKey = "rotated-public-key"
	rotated := config.CalculateOperatorConfigHash()
	if initial == first || first == rotated {
		t.Fatal("provisioning and rotating the verification key must reconcile existing functions deployments")
	}
}

func TestWarehouseWhitelistTriggersReconciliation(t *testing.T) {
	config := &Config{FunctionsServerImage: "same-image"}
	initial := config.CalculateOperatorConfigHash()
	config.WarehouseLocalWhitelist = "clickhouse.internal"
	if initial == config.CalculateOperatorConfigHash() {
		t.Fatal("a change of the warehouse whitelist must reconcile existing functions deployments")
	}
	// the list must not run into the number hashed before it
	a := &Config{PBUdfTimeoutMs: 300000, WarehouseLocalWhitelist: "ch.internal"}
	b := &Config{PBUdfTimeoutMs: 30000, WarehouseLocalWhitelist: "0ch.internal"}
	if a.CalculateOperatorConfigHash() == b.CalculateOperatorConfigHash() {
		t.Fatal("different settings must not share a hash")
	}
}

func TestWarehouseWhitelistReachesFunctionsServer(t *testing.T) {
	build := func(whitelist string) map[string]string {
		o := &Operator{
			Service: appbase.NewServiceBase("test"),
			config:  &Config{KubernetesNamespace: "newjitsu", FunctionsServerImage: "image", FunctionsServerPort: 3456, WarehouseLocalWhitelist: whitelist},
		}
		dep := o.buildDeploymentFromData(&DeploymentData{DeploymentID: "free-3-5", FunctionsClass: "free", WorkspaceIDs: []string{"ws1"}})
		env := map[string]string{}
		for _, c := range dep.Spec.Template.Spec.Containers {
			for _, e := range c.Env {
				env[e.Name] = e.Value
			}
		}
		return env
	}
	env := build("clickhouse.internal,10.0.0.5")
	if env["FETCH_FORBID_LOCAL"] != "true" || env["WAREHOUSE_LOCAL_WHITELIST"] != "clickhouse.internal,10.0.0.5" {
		t.Fatalf("functions-server must get the approved warehouse hosts next to the guard, got %v", env)
	}
	if _, set := build("")["WAREHOUSE_LOCAL_WHITELIST"]; set {
		t.Fatal("no whitelist is configured, none must be passed")
	}
	// the whitelist of user functions' fetch stays empty: the approval is for warehouses only
	if _, set := env["FETCH_LOCAL_WHITELIST"]; set {
		t.Fatal("FETCH_LOCAL_WHITELIST must not be set on functions-server")
	}
}
