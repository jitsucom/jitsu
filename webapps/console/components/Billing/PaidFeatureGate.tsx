import React from "react";
import { Alert, Button } from "antd";
import { useEntitlements } from "../../lib/entitlements";
import { WLink } from "../Workspace/WLink";

type Access = ReturnType<typeof useEntitlements>;

export function PaidFeatureNotice({ access, feature }: { access: Access; feature: "Syncs" | "Functions" }) {
  if (access.paidFeatures === true) return null;
  if (access.paidFeatures == null) {
    return access.loading ? (
      <span role="status">Checking plan…</span>
    ) : (
      <Alert
        type="warning"
        showIcon
        message="Could not verify your plan"
        action={<Button onClick={access.retry}>Retry</Button>}
      />
    );
  }
  return (
    <Alert
      type="info"
      showIcon
      message={
        feature === "Syncs"
          ? "Syncs require a paid plan"
          : "Creating, editing and debugging Functions require a paid plan"
      }
      description={
        feature === "Functions"
          ? "Functions already attached to connections keep running."
          : "Upgrade to configure, test and run service connectors."
      }
      action={
        <WLink className="text-primary" href="/settings/billing">
          View plans
        </WLink>
      }
    />
  );
}

export function SyncEditorGate({ children }: React.PropsWithChildren) {
  const access = useEntitlements();
  return access.paidFeatures === true ? <>{children}</> : <PaidFeatureNotice access={access} feature="Syncs" />;
}
