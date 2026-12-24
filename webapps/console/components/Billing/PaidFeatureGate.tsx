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

// Key this boundary by workspace and document. Preserve an open draft during
// a transient lookup failure, without mounting an editor on unverified access.
export function PaidEditorGate({
  access,
  feature,
  children,
}: React.PropsWithChildren<{ access: Access; feature: "Syncs" | "Functions" }>) {
  const [opened, setOpened] = React.useState(false);
  const allowed = access.paidFeatures;
  React.useEffect(() => {
    if (allowed !== null) setOpened(allowed);
  }, [allowed]);
  return (
    <>
      <PaidFeatureNotice access={access} feature={feature} />
      {(allowed || (allowed === null && opened)) && (
        <div style={{ display: allowed ? "contents" : "none" }}>{children}</div>
      )}
    </>
  );
}
