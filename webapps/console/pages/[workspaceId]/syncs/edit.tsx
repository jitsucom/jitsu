import { useRouter } from "next/router";
import { useEntitlements } from "../../../lib/entitlements";
import { PaidEditorGate } from "../../../components/Billing/PaidFeatureGate";
import { WorkspacePageLayout } from "../../../components/PageLayout/WorkspacePageLayout";
import { useAppConfig, useWorkspace } from "../../../lib/context";
import React from "react";
import { ErrorCard } from "../../../components/GlobalError/GlobalError";
import SyncEditorPage from "../../../components/SyncEditorPage/SyncEditorPage";
import { Redirect } from "../../../components/Redirect/Redirect";
import { getCoreDestinationTypeNonStrict } from "../../../lib/schema/destinations";
import { useConfigObjectLinks, useConfigObjectList } from "../../../lib/store";
import { z } from "zod";
import { ConfigurationObjectLinkDbModel } from "../../../prisma/schema";

const Loader = () => {
  const workspace = useWorkspace();
  const access = useEntitlements();
  const router = useRouter();
  const appconfig = useAppConfig();

  const links = useConfigObjectLinks({ withData: true });
  const services = useConfigObjectList("service");
  const destinations = useConfigObjectList("destination");

  if (!(appconfig.syncs.enabled || workspace.featuresEnabled.includes("syncs"))) {
    return (
      <ErrorCard
        title={"Feature is not enabled"}
        error={{ message: "'Sources Sync' feature is not enabled for current project." }}
        hideActions={true}
      />
    );
  }

  if (access.syncs === false && !router.query.id && !router.query.serviceId) {
    return <Redirect replace href={`/${workspace.slugOrId}/services?showCatalog=true`} />;
  }

  const bulkerDsts = destinations.filter(d => {
    const dest = getCoreDestinationTypeNonStrict(d.destinationType);
    return dest && (dest.usesBulker || dest.syncs || dest.id === "webhook");
  });
  //protection from faulty redirects to this page
  if (access.syncs && services.length === 0) {
    return <Redirect replace href={`/${workspace.slugOrId}/services`} />;
  } else if (access.syncs && bulkerDsts.length === 0) {
    return <Redirect replace href={`/${workspace.slugOrId}/destinations`} />;
  }
  return (
    <PaidEditorGate
      key={[workspace.id, router.query.id, router.query.serviceId].join(":")}
      access={access}
      feature="Syncs"
    >
      <SyncEditorPage
        minimumSyncIntervalMinutes={access.minimumSyncIntervalMinutes}
        services={services}
        destinations={bulkerDsts}
        links={links as z.infer<typeof ConfigurationObjectLinkDbModel>[]}
      />
    </PaidEditorGate>
  );
};

const RootComponent: React.FC = () => {
  return (
    <WorkspacePageLayout>
      <div className="flex justify-center">
        <Loader />
      </div>
    </WorkspacePageLayout>
  );
};

RootComponent.displayName = "SyncEditorPage";

export default RootComponent;
