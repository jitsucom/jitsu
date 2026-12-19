import { coreDestinationsMap } from "./destinations";
import { safeParseWithDate } from "../zod";
import { ApiError } from "../shared/errors";
import {
  ApiKey,
  ConfigObjectType,
  ConnectorImageConfig,
  DestinationConfig,
  FunctionConfig,
  MiscEntity,
  ModelConfig,
  NotificationChannel,
  ServiceConfig,
  StreamConfig,
  WorkspaceDomain,
} from "./index";
import { assertDefined, createHash, deepCopy, deepMerge, requireDefined } from "juava";
import { checkDomain, checkOrAddToIngress, isDomainAvailableForSave } from "../server/custom-domains";
import { enforcementInForce, isServedClaim, verificationEnforced } from "../server/domain-verification";
import { ZodType, ZodTypeDef } from "zod";
import { getServerLog } from "../server/log";
import { getWildcardDomains } from "../../pages/api/[workspaceId]/domain-check";
import { isSlackWebhookUrl } from "../shared/slack-webhook";
import {
  assertSecretsStayWithTarget,
  getDestinationSecretPaths,
  getServiceSecretPaths,
  getServiceTargetKinds,
  maskSecrets,
  removeMaskedValues,
} from "./secrets";
import { db } from "../server/db";
import { ConfigApiDeleteOptions } from "../useApi";
import pick from "lodash/pick";

const log = getServerLog("config-objects");

function hashKeys(newKeys: ApiKey[], oldKeys: ApiKey[]): ApiKey[] {
  const oldKeysIndex = Object.values(oldKeys).reduce((acc, key) => ({ ...acc, [key.id]: key }), {});
  return newKeys.map(k => ({
    id: k.id,
    hint: k.hint,
    hash: k.hash
      ? k.hash
      : k.plaintext
      ? createHash(k.plaintext)
      : requireDefined(oldKeysIndex[k.id], `Key with id ${k.id} should either be known, or hash a plaintext value`)
          .hash,
  }));
}

/**
 * Handles linked connections check and deletion for stream, destination, and service objects.
 * This is a shared method used by onDelete handlers.
 */
export async function handleLinkedConnections(
  workspaceId: string,
  objectId: string,
  objectType: string,
  options?: ConfigApiDeleteOptions
): Promise<void> {
  if (!options?.strict && !options?.cascade) {
    return;
  }
  // Check for linked connections
  const linkedConnections = await db.prisma().configurationObjectLink.findMany({
    where: {
      workspaceId,
      deleted: false,
      OR: [{ fromId: objectId }, { toId: objectId }],
    },
  });
  if (linkedConnections.length === 0) {
    return;
  }

  // Cascade takes precedence over strict
  if (options?.cascade) {
    // Delete all linked connections before deleting the object.
    // Sync deletions are picked up by syncctl on its next /api/admin/export/syncs poll.
    for (const link of linkedConnections) {
      await db.prisma().configurationObjectLink.update({
        where: { id: link.id },
        data: { deleted: true },
      });
    }
  } else if (options?.strict) {
    throw new ApiError(`Cannot delete ${objectType} because it has ${linkedConnections.length} linked connections`, {
      status: 409,
      responseObject: {
        code: "LINKED_CONNECTIONS_EXIST",
        linkedConnectionsCount: linkedConnections.length,
        linkedConnections: linkedConnections.map(link => ({
          id: link.id,
          type: link.type || "push",
          fromId: link.fromId,
          toId: link.toId,
        })),
      },
    });
  }
}

/**
 * Parses a config object. A config that does not validate is a 400 that carries the validation issues and nothing else:
 * the object is never echoed, because on an update it is the stored config merged with the patch, so it holds the stored
 * secrets, and the API handler sends the response object to the caller and writes it to the logs (JITSU-280).
 */
export function parseObject(type: string, obj: any): any {
  const configType = getConfigObjectType(type);
  assertDefined(configType, `Unknown config object type ${type}`);
  const parseResult = safeParseWithDate(configType.schema, obj);
  if (!parseResult.success) {
    throw new ApiError(`Failed to validate schema of ${type}`, {
      status: 400,
      responseObject: { error: parseResult.error },
    });
  }
  const topLevelObject = parseResult.data;
  //we're parsing same object twice here, but it's not a big deal
  const narrowParseResult = configType.narrowSchema(topLevelObject, configType.schema).safeParse(obj);
  if (!narrowParseResult.success) {
    throw new ApiError(`Failed to validate schema of ${type}`, {
      status: 400,
      responseObject: { error: narrowParseResult.error },
    });
  }
  return narrowParseResult.data;
}

/**
 * A stored config with the schema defaults applied (a PostHog destination without a host gets the default one), or the
 * config as it is when it doesn't parse. For comparing a stored config with a submitted one, which is always parsed.
 */
export function withSchemaDefaults(type: string, obj: any): any {
  // A stored config has no `id` and `workspaceId` (the service removes them before saving) but the schema requires
  // them, so they are supplied for parsing and taken out of the result again
  const entity = { type, id: "-", workspaceId: "-", ...obj };
  try {
    const parsed = parseObject(type, entity);
    for (const key of ["id", "workspaceId"]) {
      if (!(key in (obj ?? {}))) delete parsed[key];
    }
    return parsed;
  } catch {
    return obj;
  }
}

export type OptionalKeys<T> = {
  [K in keyof T]-?: undefined extends { [K2 in keyof T]: K2 }[K] ? K : never;
}[keyof T];

export const getAllConfigObjectTypeNames = (): string[] => {
  return Object.keys(configObjectTypes);
};

// Own-key lookup: a plain-object registry inherits Object.prototype, so a bare
// index would resolve e.g. "toString" to a function and defeat the 404 guards.
export const getConfigObjectTypeNonStrict = (type: string): ConfigObjectType | undefined =>
  Object.prototype.hasOwnProperty.call(configObjectTypes, type) ? configObjectTypes[type] : undefined;

export const getConfigObjectType: (type: string) => Required<ConfigObjectType> = type => {
  const configType = configObjectTypes[type];
  assertDefined(configType, `Unknown config object type ${type}`);
  //This crazy type really means "give me all optional properties, for which we need provide a default values"
  const defaults: Required<Pick<ConfigObjectType, OptionalKeys<ConfigObjectType>>> = {
    narrowSchema: function (obj, originalSchema): ZodType<any, ZodTypeDef, any> {
      return originalSchema;
    },
    inputFilter: async function (val: any) {
      return val;
    },
    merge: async function (original: any, patch: Partial<any>) {
      return deepMerge(original, patch);
    },
    outputFilter: async function (original: any) {
      return original;
    },
    onDelete: async function (_original: any, _options?: ConfigApiDeleteOptions) {},
  };

  return { ...defaults, ...configType };
};

const configObjectTypes: Record<string, ConfigObjectType> = {
  model: {
    schema: ModelConfig,
    // Preserve explicit replacement/clearing of optional cursor/delete fields.
    merge: async (original, patch) => {
      const merged = { ...original, ...patch };
      // JSON null is the API's explicit clearing operation for optional fields.
      if (merged.cursor === null) delete merged.cursor;
      if (merged.deleteColumn === null) delete merged.deleteColumn;
      return merged;
    },
  },
  destination: {
    schema: DestinationConfig,
    outputFilter: async (obj: DestinationConfig) => {
      if (obj.provisioned) {
        return pick(obj, "id", "type", "workspaceId", "name", "destinationType", "provisioned");
      } else {
        // Mask secrets for non-provisioned destinations
        const secretPaths = getDestinationSecretPaths(obj.destinationType);
        return maskSecrets(obj, secretPaths);
      }
    },
    merge: async (original: DestinationConfig, patch: Partial<DestinationConfig>): Promise<any> => {
      if (patch.provisioned) {
        throw new ApiError(`Can't set destination to provisioned destination through API (${original.id})`);
      }
      // Remove masked values before merge
      const secretPaths = getDestinationSecretPaths(original.destinationType);
      const cleanedPatch = removeMaskedValues(patch, secretPaths);
      const before = deepCopy(original);
      const merged = deepMerge(original, cleanedPatch);
      assertSecretsStayWithTarget(withSchemaDefaults("destination", before), patch, merged, secretPaths);
      return merged;
    },

    inputFilter: async (obj: DestinationConfig, context) => {
      if (context === "create" && obj.provisioned) {
        throw new ApiError(`Can't create provisioned destination through API (${obj.id})`);
      }
      // Remove masked values
      const secretPaths = getDestinationSecretPaths(obj.destinationType);
      return removeMaskedValues(obj, secretPaths);
    },
    narrowSchema: obj => {
      const type = obj.destinationType;
      const destinationType = coreDestinationsMap[type];
      assertDefined(destinationType, `Unknown destination type ${type}`);
      return DestinationConfig.merge(destinationType.credentials);
    },
    onDelete: async (original: DestinationConfig, options) => {
      await handleLinkedConnections(original.workspaceId, original.id, "destination", options);
    },
  },
  stream: {
    schema: StreamConfig,
    merge(original: any, patch: Partial<any>): any {
      const merged = {
        ...original,
        ...patch,
        privateKeys: patch.privateKeys
          ? hashKeys(patch.privateKeys, original.privateKeys || [])
          : original.privateKeys || [],
        publicKeys: patch.publicKeys
          ? hashKeys(patch.publicKeys, original.publicKeys || [])
          : original.publicKeys || [],
      };
      // TODO: dirty workaround for not be able to clear authorizedJavaScriptDomains
      if (!patch.authorizedJavaScriptDomains) {
        delete merged.authorizedJavaScriptDomains;
      }
      return merged;
    },

    inputFilter: async (obj, _, workspace, existing, provisioned) => {
      const workspaceId = workspace.id;
      // Under enforce a name that is already on the stored stream is not claimed again, as in writeClaimingDomains: after a takeover (and an administrator's grant to the
      // new holder) the former holder's stream still lists the name, and an edit that does not touch it must save. Only the names the edit attaches are checked.
      // While the rollout guard is on the names are published as they are stored, so the rule applies only when enforcement is in force (enforcementInForce).
      const already = new Set<string>(
        (await enforcementInForce(db.prisma())) && Array.isArray(existing?.domains)
          ? existing.domains
              .filter((d: unknown): d is string => typeof d === "string")
              .map((d: string) => d.trim().toLowerCase())
          : []
      );
      outer: for (const domain of obj.domains || []) {
        const domainToCheck = domain.trim().toLowerCase();
        if (!checkDomain(domainToCheck)) {
          log.atWarn().log(`Domain '${domainToCheck}' is not a valid domain name`);
          throw new ApiError(`Domain ${domainToCheck} is not a valid domain name`);
        }
        const domainAvailability = already.has(domainToCheck)
          ? { available: true as const }
          : await isDomainAvailableForSave(domainToCheck, workspace);
        if (!domainAvailability.available) {
          log
            .atWarn()
            .log(
              `Domain ${domainToCheck} can't be added to workspace ${workspaceId}, it is already in use by other workspaces: ${domainAvailability.usedInWorkspace}`
            );
          throw new ApiError(`Domain ${domainToCheck} is already in use by other workspace`);
        }
        // Under enforce a wildcard is never provisioned (it needs a DNS authorization, which enforce keeps away from the ingress manager), so it covers nothing:
        // a name under it is provisioned as itself when it is proven, by the claim check below.
        const wildcardDomains = verificationEnforced() ? [] : await getWildcardDomains(workspaceId);
        for (const wildcardDomain of wildcardDomains) {
          if (domainToCheck.endsWith(wildcardDomain.toLowerCase().replace("*", ""))) {
            log
              .atInfo()
              .log(
                `No need to check ingress status for ${domainToCheck} since it is under wildcard domain: ${wildcardDomain}`
              );
            continue outer;
          }
        }
        // JITSU-304 phase 2: under enforce a name this workspace has not proven (or had grandfathered) gets no ingress entry and no certificate.
        // A new name has no claim yet when it is saved, so it waits for its proof; the editor provisions it after Verify.
        if (verificationEnforced() && !(await isServedClaim(db.prisma(), workspaceId, domainToCheck))) {
          log
            .atInfo()
            .log(
              `Domain ${domainToCheck} of workspace ${workspaceId} is not verified: no ingress entry is made for it`
            );
          continue;
        }
        try {
          provisioned?.add(domainToCheck);
          const ingressStatus = await checkOrAddToIngress(domainToCheck);
          log.atInfo().log(`Ingress status for ${domainToCheck}: ${JSON.stringify(ingressStatus)}`);
          if (!ingressStatus) {
            log.atWarn().log(`Incorrect ingress status ${domainToCheck} is not valid`);
          }
        } catch (e) {
          log.atError().withCause(e).log(`Error checking ingress status for ${domainToCheck}`);
        }
      }
      return {
        ...obj,
        domains: obj.domains?.map(d => d.trim().toLowerCase()) || [],
        privateKeys: hashKeys(obj.privateKeys || [], []),
        publicKeys: hashKeys(obj.publicKeys || [], []),
      };
    },
    outputFilter: async (original: StreamConfig) => {
      return {
        ...original,
        domains: original.domains?.map(d => d.trim().toLowerCase()),
        privateKeys: (original.privateKeys || []).map(k => ({ ...k, plaintext: undefined, hash: undefined })),
        publicKeys: (original.publicKeys || []).map(k => ({ ...k, plaintext: undefined, hash: undefined })),
      };
    },
    onDelete: async (original: StreamConfig, options) => {
      await handleLinkedConnections(original.workspaceId, original.id, "stream", options);
    },
  },
  function: {
    schema: FunctionConfig,
    onDelete: async (original: FunctionConfig, options) => {
      if (!options?.strict) {
        return;
      }

      // Check if function is used in any connections
      const allLinks = await db.prisma().configurationObjectLink.findMany({
        where: { workspaceId: original.workspaceId, deleted: false, type: "push" },
      });

      const connectionsUsingFunction = allLinks.filter(link => {
        const functions = link.data?.["functions"];
        if (Array.isArray(functions)) {
          return functions.some((f: any) => f.functionId === "udf." + original.id);
        }
        return false;
      });

      // Check if function is used in any profile builders
      const profileBuilders = await db.prisma().profileBuilder.findMany({
        where: { workspaceId: original.workspaceId, deleted: false },
      });

      const profileBuildersUsingFunction = profileBuilders.filter(pb => {
        const functions = pb.connectionOptions?.["functions"];
        if (Array.isArray(functions)) {
          return functions.some((f: any) => f.functionId === "udf." + original.id);
        }
        return false;
      });

      if (connectionsUsingFunction.length > 0 || profileBuildersUsingFunction.length > 0) {
        throw new ApiError(
          `Cannot delete function because it is being used by ${connectionsUsingFunction.length} connection(s) and ${profileBuildersUsingFunction.length} profile builder(s)`,
          {
            status: 409,
            responseObject: {
              code: "FUNCTION_IN_USE",
              connectionsCount: connectionsUsingFunction.length,
              profileBuildersCount: profileBuildersUsingFunction.length,
              connections: connectionsUsingFunction.map(link => ({
                id: link.id,
                type: link.type || "push",
                fromId: link.fromId,
                toId: link.toId,
              })),
              profileBuilders: profileBuildersUsingFunction.map(pb => ({
                id: pb.id,
                name: pb.name,
              })),
            },
          }
        );
      }
    },
  },
  service: {
    schema: ServiceConfig,
    outputFilter: async (obj: ServiceConfig) => {
      // Mask secrets for services
      const secretPaths = await getServiceSecretPaths(obj.package, obj.version);
      return maskSecrets(obj, secretPaths);
    },
    merge: async (original: ServiceConfig, patch: Partial<ServiceConfig>): Promise<any> => {
      // Remove masked values before merge
      const secretPaths = await getServiceSecretPaths(original.package, original.version);
      const cleanedPatch = removeMaskedValues(patch, secretPaths);
      const before = deepCopy(original);
      const merged = deepMerge(original, cleanedPatch);
      // JITSU-285: which fields move the connection comes from the connector spec, not from the field names alone
      const kinds = await getServiceTargetKinds(original.package, original.version);
      assertSecretsStayWithTarget(withSchemaDefaults("service", before), patch, merged, secretPaths, kinds);
      return merged;
    },
    inputFilter: async (obj: ServiceConfig) => {
      // Remove masked values
      const secretPaths = await getServiceSecretPaths(obj.package, obj.version);
      return removeMaskedValues(obj, secretPaths);
    },
    onDelete: async (original: ServiceConfig, options) => {
      await handleLinkedConnections(original.workspaceId, original.id, "service", options);
    },
  },
  "custom-image": {
    schema: ConnectorImageConfig,
  },
  domain: {
    schema: WorkspaceDomain,
    inputFilter: async (obj, _, workspace, existing) => {
      const domainToCheck = obj.name.trim().toLowerCase();
      if (!checkDomain(domainToCheck)) {
        log.atWarn().log(`Domain '${domainToCheck}' is not a valid domain name`);
        throw new ApiError(`Domain ${domainToCheck} is not a valid domain name`);
      }
      // Same rule as for stream domains: export merges domain objects into every stream,
      // so a name claimed by another workspace would route that workspace's events here
      // Under enforce the name the stored object already has is not claimed again (see the stream filter and writeClaimingDomains).
      const unchanged =
        (await enforcementInForce(db.prisma())) &&
        typeof existing?.name === "string" &&
        existing.name.trim().toLowerCase() === domainToCheck;
      const domainAvailability = unchanged
        ? { available: true as const }
        : await isDomainAvailableForSave(domainToCheck, workspace);
      if (!domainAvailability.available) {
        log
          .atWarn()
          .log(
            `Domain ${domainToCheck} can't be added to workspace ${workspace.id}, it is already in use by other workspaces: ${domainAvailability.usedInWorkspace}`
          );
        throw new ApiError(`Domain ${domainToCheck} is already in use by other workspace`);
      }
      return {
        ...obj,
        name: domainToCheck,
      };
    },
    outputFilter: async (original: WorkspaceDomain) => {
      return {
        ...original,
        name: original.name.trim().toLowerCase(),
      };
    },
  },
  misc: {
    schema: MiscEntity,
  },
  notification: {
    schema: NotificationChannel,
    inputFilter: async (obj: NotificationChannel) => {
      if (obj.channel === "slack" && obj.slackWebhookUrl && !isSlackWebhookUrl(obj.slackWebhookUrl)) {
        throw new ApiError("Slack webhook URL must look like https://hooks.slack.com/services/...", { status: 400 });
      }
      return obj;
    },
  },
} as const;
