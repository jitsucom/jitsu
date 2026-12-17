package main

import (
	"context"
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestHPAMaxByDeployment(t *testing.T) {
	ctx := context.Background()
	client := fake.NewSimpleClientset()
	t.Setenv("OPERATOR_REPOSITORY_BASE_URL", "test")
	t.Setenv("OPERATOR_RAW_AUTH_TOKENS", "test")
	t.Setenv("OPERATOR_HPA_ENABLED", "true")
	t.Setenv("OPERATOR_MIN_REPLICAS_PREMIUM", "4")
	t.Setenv("OPERATOR_HPA_MAX_REPLICAS", "80")
	t.Setenv("OPERATOR_KUBERNETES_NAMESPACE", "test")
	t.Setenv("OPERATOR_INSTANCE_ID", "test")
	t.Setenv("OPERATOR_HPA_MAX_REPLICAS_BY_DEPLOYMENT", `{"heavy":96,"other":1}`)
	c := &Config{}
	if err := appbase.InitAppConfig(c, &appbase.AppSettings{ConfigPath: t.TempDir(), ConfigName: "operator", ConfigType: "yaml", EnvPrefix: "OPERATOR"}); err != nil {
		t.Fatal(err)
	}
	op := &Operator{clientset: client, config: c, Service: appbase.NewServiceBase("test")}
	desired := map[string]*DeploymentData{}
	existing := map[string]*DeploymentData{}
	for _, id := range []string{"heavy", "other"} {
		d := &DeploymentData{DeploymentID: id, FunctionsClass: FunctionsClassPremium}
		desired[id] = d
		existing[id] = d
		if err := op.createOrUpdateHPA(ctx, d); err != nil {
			t.Fatal(err)
		}
	}
	hpas := client.AutoscalingV2().HorizontalPodAutoscalers("test")
	check := func(id string, max int32, override bool) {
		t.Helper()
		h, err := hpas.Get(ctx, id+hpaSuffix, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if h.Spec.MaxReplicas != max || (h.Annotations[annotationHPAMaxOverride] != "") != override {
			t.Fatalf("%s got maximum %d and annotations %v", id, h.Spec.MaxReplicas, h.Annotations)
		}
	}
	check("heavy", 96, true)
	check("other", 80, false)
	reconcile := func(wantWrites int) {
		t.Helper()
		client.ClearActions()
		if err := op.reconcileHPALimits(ctx, desired, existing); err != nil {
			t.Fatal(err)
		}
		writes := 0
		for _, a := range client.Actions() {
			if a.GetVerb() == "list" {
				continue
			}
			if a.GetVerb() != "update" || a.GetResource().Resource != "horizontalpodautoscalers" {
				t.Fatalf("unexpected API action: %v", a)
			}
			writes++
		}
		if writes != wantWrites {
			t.Fatalf("expected %d HPA updates, got %d", wantWrites, writes)
		}
	}
	reconcile(0)
	c.maxReplicasByDeployment["heavy"] = 100
	reconcile(1)
	check("heavy", 100, true)
	delete(c.maxReplicasByDeployment, "heavy")
	reconcile(1)
	check("heavy", 80, false)
	c.maxReplicasByDeployment["other"] = 96
	reconcile(1)
	check("other", 96, true)
	c.maxReplicasByDeployment["other"] = 1
	reconcile(1)
	check("other", 80, false)
	reconcile(0)

	// The old premium deployment remains live while its replacement rolls out.
	c.maxReplicasByDeployment["heavy"] = 96
	reconcile(1)
	delete(desired, "heavy")
	c.maxReplicasByDeployment["heavy"] = 120
	reconcile(1)
	check("heavy", 120, true)
	c.maxReplicasByDeployment["heavy"] = 2
	reconcile(1)
	check("heavy", 80, false)
	c.maxReplicasByDeployment["heavy"] = 96
	reconcile(1)
	check("heavy", 96, true)
	delete(c.maxReplicasByDeployment, "heavy")
	reconcile(1)
	check("heavy", 80, false)
	reconcile(0)

	desired["heavy"] = existing["heavy"]
	c.maxReplicasByDeployment["heavy"] = 96
	reconcile(1)
	delete(desired, "heavy")
	delete(c.maxReplicasByDeployment, "heavy")
	delete(c.maxReplicasByDeployment, "other")
	c.HPAMaxReplicas = 3
	reconcile(1)
	check("heavy", c.MinReplicasPremium, false)
	reconcile(0)
	c.HPAMaxReplicas = 80
	reconcile(1)
	check("heavy", 80, false)
	reconcile(0)

	// The remaining HPA still has its old floor. Apply the new class minimum
	// before evaluating a ceiling between the old and new floors.
	h, err := hpas.Get(ctx, "other"+hpaSuffix, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	h.Annotations["example.com/owner"] = "ops"
	if _, err = hpas.Update(ctx, h, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	c.MinReplicasPremium = 8
	c.maxReplicasByDeployment["other"] = 6
	reconcile(1)
	check("other", 80, false)
	h, err = hpas.Get(ctx, "other"+hpaSuffix, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if h.Annotations["example.com/owner"] != "ops" {
		t.Fatal("lost unrelated HPA annotation")
	}
	if *h.Spec.MinReplicas != 8 || h.Spec.Behavior.ScaleUp.Policies[0].Value != 16 {
		t.Fatalf("unexpected floor or scale-up policy: %+v", h.Spec)
	}
	reconcile(0)
	// A class change that has not reached the deployment must not lower its HPA.
	desired["other"] = &DeploymentData{DeploymentID: "other", FunctionsClass: FunctionsClassDedicated}
	reconcile(0)
	check("other", 80, false)
	c.maxReplicasByDeployment["other"] = 96
	reconcile(1)
	check("other", 96, true)
	delete(c.maxReplicasByDeployment, "other")
	reconcile(1)
	check("other", 80, false)
	h, err = hpas.Get(ctx, "other"+hpaSuffix, metav1.GetOptions{})
	if err != nil || *h.Spec.MinReplicas != 8 {
		t.Fatalf("serving floor changed during handoff: %v", err)
	}
	reconcile(0)
}

func TestHPACeilingAfterPremiumMinimumChanges(t *testing.T) {
	for _, tc := range []struct {
		name       string
		globalMax  int32
		manualMax  int32
		wantMax    int32
		retuned    int32
		retunedMin int32
		newGlobal  int32
		restored   int32
	}{
		{name: "removed override falls back to global", globalMax: 6, wantMax: 8, restored: 6},
		{name: "preserve manual ceiling", globalMax: 80, manualMax: 96, wantMax: 96, restored: 96},
		{name: "temporarily raise manual ceiling", globalMax: 80, manualMax: 6, wantMax: 8, restored: 6},
		{name: "keep manual change while clamped", globalMax: 6, wantMax: 8, retuned: 24, restored: 24},
		{name: "keep manual change to both bounds", globalMax: 6, wantMax: 8, retunedMin: 12, retuned: 12, restored: 12},
		{name: "restore current global after override removal", globalMax: 6, wantMax: 8, newGlobal: 8, restored: 8},
		{name: "apply higher global with unchanged floor", globalMax: 6, wantMax: 8, newGlobal: 16, restored: 16},
		{name: "keep manual ceiling across global changes", globalMax: 80, manualMax: 6, wantMax: 8, newGlobal: 12, restored: 6},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			client := fake.NewSimpleClientset()
			c := &Config{HPAEnabled: true, HPAMaxReplicas: tc.globalMax, MinReplicasPremium: 4}
			c.KubernetesNamespace = "test"
			data := &DeploymentData{DeploymentID: "heavy", FunctionsClass: FunctionsClassPremium}
			if tc.manualMax == 0 {
				c.maxReplicasByDeployment = map[string]int32{data.DeploymentID: 96}
			}
			op := &Operator{clientset: client, config: c}
			if err := op.createOrUpdateHPA(ctx, data); err != nil {
				t.Fatal(err)
			}
			hpas := client.AutoscalingV2().HorizontalPodAutoscalers(c.KubernetesNamespace)
			name := data.DeploymentID + hpaSuffix
			if tc.manualMax != 0 {
				h, err := hpas.Get(ctx, name, metav1.GetOptions{})
				if err != nil {
					t.Fatal(err)
				}
				h.Spec.MaxReplicas = tc.manualMax
				if _, err := hpas.Update(ctx, h, metav1.UpdateOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			delete(c.maxReplicasByDeployment, data.DeploymentID)
			c.MinReplicasPremium = 8
			deployments := map[string]*DeploymentData{data.DeploymentID: data}
			if err := op.reconcileHPALimits(ctx, deployments, deployments); err != nil {
				t.Fatal(err)
			}
			h, err := hpas.Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if h.Spec.MinReplicas == nil || *h.Spec.MinReplicas != 8 || h.Spec.MaxReplicas != tc.wantMax || h.Annotations[annotationHPAMaxOverride] != "" {
				t.Fatalf("unexpected HPA bounds or override: spec=%+v annotations=%v", h.Spec, h.Annotations)
			}
			if tc.retuned != 0 {
				h.Spec.MaxReplicas = tc.retuned
				if tc.retunedMin != 0 {
					h.Spec.MinReplicas = &tc.retunedMin
				}
				if _, err := hpas.Update(ctx, h, metav1.UpdateOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			// The Deployment can have the new hash while the HPA update failed.
			// The HPA-only pass must converge using the current configuration.
			if tc.newGlobal != 0 {
				c.HPAMaxReplicas = tc.newGlobal
			}
			// Multiple floor changes must not replace the original ceiling with an intermediate one.
			for _, floor := range []int32{8, 10, 7, 4} {
				c.MinReplicasPremium = floor
				if err := op.reconcileHPALimits(ctx, deployments, deployments); err != nil {
					t.Fatal(err)
				}
				h, err = hpas.Get(ctx, name, metav1.GetOptions{})
				if err != nil {
					t.Fatal(err)
				}
				if *h.Spec.MinReplicas != floor || h.Spec.MaxReplicas != max(floor, tc.restored) {
					t.Fatalf("floor %d: unexpected bounds %d..%d", floor, *h.Spec.MinReplicas, h.Spec.MaxReplicas)
				}
			}
			if h.Annotations[annotationHPAMaxBeforeFloor] != "" {
				t.Fatalf("stale ceiling after restoration: %v", h.Annotations)
			}
		})
	}
}

func TestInvalidHPAMaxByDeployment(t *testing.T) {
	for _, raw := range []string{"null", `{"heavy":0}`, `{"heavy":"large"}`, `{"":96}`} {
		c := Config{RepositoryBaseURL: "test", HPAMaxReplicasByDeployment: raw}
		if err := c.PostInit(&appbase.AppSettings{}); err == nil {
			t.Errorf("accepted invalid override %s", raw)
		}
	}
}
