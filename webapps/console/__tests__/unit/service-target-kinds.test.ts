import { describe, expect, it } from "vitest";
import {
  assertSecretsStayWithTarget,
  changedConnectionTargets,
  changedTargetFieldsBetween,
  fieldKindsFromSpec,
  unmaskSecretsFromOriginal,
} from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

// JITSU-285. A service (an Airbyte connector) has no `target: true` marker in its spec, and the specs carry no `format: uri` or `hostname` either (read-only
// query of the connectors in use, 7 Dec 2026: `format` is only ever date or date-time). What a spec CAN say is that a field cannot move the connection:
// it is a date, an enum or const (a closed list), or not a string. Every other string is free text and counts as a target unless its name is on a short
// reviewed list of harmless names, so a field a connector adds later is treated as a target until someone classifies it.

const spec = (properties: Record<string, any>) => ({ connectionSpecification: { properties } });

// the field layouts of connectors in production that matter for this rule
const SPEC = spec({
  store_front: { type: "string", title: "A field with a name no rule has seen" },
  shop: { type: "string" },
  connection_string: { type: "string" },
  jdbc_url_params: { type: "string" },
  hosts: { type: "array", items: { type: "string" } },
  host_choice: { type: "string", enum: ["eu.example.com", "us.example.com"] },
  security_protocol: { type: "string", enum: ["PLAINTEXT", "SSL"] },
  start_date: { type: "string", format: "date" },
  updated_since: { type: "string", format: "date-time" },
  server_time_zone: { type: "string" },
  client_id: { type: "string" },
  username: { type: "string" },
  database: { type: "string" },
  port: { type: "integer" },
  use_ssl: { type: "boolean" },
  sslServerCA: { type: "string" },
  api_key: { type: "string", airbyte_secret: true },
  tunnel: {
    type: "object",
    oneOf: [
      { properties: { tunnel_method: { const: "NO_TUNNEL" } } },
      {
        properties: {
          tunnel_method: { const: "SSH" },
          tunnel_host: { type: "string" },
          tunnel_user: { type: "string" },
          tunnel_password: { type: "string", airbyte_secret: true },
        },
      },
    ],
  },
});

const kinds = fieldKindsFromSpec(SPEC)!;

const service = (credentials: Record<string, any>) => ({
  name: "src",
  protocol: "airbyte",
  package: "airbyte/source-example",
  version: "1.0.0",
  credentials,
});
const stored = service({
  store_front: "shop.customer.com",
  shop: "store.customer.com",
  start_date: "2024-01-01",
  server_time_zone: "UTC",
  client_id: "c1",
  username: "app",
  database: "main",
  port: 5432,
  api_key: "real-key",
});
const submit = (changes: Record<string, any>) => ({
  ...stored,
  credentials: { ...stored.credentials, ...changes, api_key: MASKED_SECRET },
});

describe("fieldKindsFromSpec", () => {
  it("classifies every field of a connector spec by what it can do to the connection", () => {
    expect(Object.fromEntries(kinds)).toMatchObject({
      "credentials.store_front": "free",
      "credentials.shop": "free",
      "credentials.hosts": "free", // a list of plain strings
      "credentials.host_choice": "selector", // a closed list, but of hosts: the choice decides where the credentials go
      "credentials.security_protocol": "harmless",
      "credentials.start_date": "harmless",
      "credentials.updated_since": "harmless",
      "credentials.port": "harmless",
      "credentials.use_ssl": "harmless",
      "credentials.api_key": "secret",
      "credentials.tunnel": "container",
      "credentials.tunnel.tunnel_method": "harmless", // const
      "credentials.tunnel.tunnel_host": "free", // inside a oneOf option, under the parent's path
      "credentials.tunnel.tunnel_password": "secret",
    });
  });

  it("is free when the same path is free in one option and closed in another", () => {
    const s = spec({
      mode: {
        type: "object",
        oneOf: [{ properties: { target: { const: "none" } } }, { properties: { target: { type: "string" } } }],
      },
    });
    expect(fieldKindsFromSpec(s)!.get("credentials.mode.target")).toBe("free");
  });

  it("answers nothing for a spec it cannot read, so the name rule stays in charge", () => {
    for (const bad of [
      undefined,
      null,
      {},
      { connectionSpecification: {} },
      { connectionSpecification: { properties: 1 } },
    ]) {
      expect(fieldKindsFromSpec(bad as any)).toBeUndefined();
    }
  });
});

describe("changedConnectionTargets with the kinds of a spec", () => {
  it("treats a changed free-form string as a target even when its name is one no rule has seen", () => {
    expect(changedConnectionTargets(submit({ store_front: "attacker.example" }), stored, kinds)).toEqual([
      "credentials.store_front",
    ]);
    // the name rule alone does not see it: this is the gap of the ticket
    expect(changedConnectionTargets(submit({ store_front: "attacker.example" }), stored)).toEqual([]);
  });

  it("still sees the fields the name rule saw: shop, connection_string, jdbc_url_params and a list of hosts", () => {
    for (const [field, value] of [
      ["shop", "attacker.example"],
      ["connection_string", "mongodb://attacker.example"],
      ["jdbc_url_params", "socketFactory=evil"],
      ["hosts", ["attacker.example"]],
    ] as const) {
      expect(changedConnectionTargets(submit({ [field]: value }), stored, kinds), field).toEqual([
        `credentials.${field}`,
      ]);
    }
  });

  it("does not treat a date, a closed list, a number or a boolean as a target, even when the name looks like one", () => {
    for (const change of [
      { start_date: "2025-01-01" },
      { updated_since: "2025-01-01T00:00:00Z" },
      { security_protocol: "SSL" }, // "security" contains "uri"
      { port: 6543 },
      { use_ssl: true },
    ]) {
      expect(changedConnectionTargets(submit(change), stored, kinds), JSON.stringify(change)).toEqual([]);
    }
  });

  // A closed list cannot point at an attacker's host, but it can choose between hosts, and each of them gets the saved credentials. Airbyte's Qonto connector
  // has an `endpoint` enum with its production host and a Stoplight mock; the old name rule asked for the key again when it changed (review of 7 Dec 2026).
  it("treats a choice between hosts as a target, and a closed list of anything else as harmless", () => {
    const k = fieldKindsFromSpec(
      spec({
        endpoint: { type: "string", enum: ["https://thirdparty.qonto.com", "https://stoplight.io/mocks/qonto/api"] },
        region: { type: "string", enum: ["eu1.example.com", "us1.example.com"] },
        base: { type: "string", enum: ["api.example.com:8443"] },
        versions: { type: "string", enum: ["1.2", "2.0", "v3.1.4"] },
        protocol: { type: "string", enum: ["PLAINTEXT", "SSL", "SASL_SSL"] },
        format: { type: "string", enum: ["json", "csv", "a.b"] },
        mode: { type: "string", const: "fast" },
        hosts: { type: "array", items: { type: "string", enum: ["a.example.com", "b.example.com"] } },
        flags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
        api_key: { type: "string", airbyte_secret: true },
      })
    )!;
    for (const field of ["endpoint", "region", "base", "hosts"]) {
      expect(k.get(`credentials.${field}`), field).toBe("selector");
    }
    for (const field of ["versions", "protocol", "format", "mode", "flags"]) {
      expect(k.get(`credentials.${field}`), field).toBe("harmless");
    }
    const stored = {
      package: "airbyte/source-qonto",
      version: "1",
      credentials: { endpoint: "https://thirdparty.qonto.com", api_key: "real-key" },
    };
    const moved = {
      ...stored,
      credentials: { endpoint: "https://stoplight.io/mocks/qonto/api", api_key: MASKED_SECRET },
    };
    expect(changedConnectionTargets(moved, stored, k)).toEqual(["credentials.endpoint"]);
    // the same value is not a change
    expect(
      changedConnectionTargets({ ...stored, credentials: { ...stored.credentials, api_key: MASKED_SECRET } }, stored, k)
    ).toEqual([]);
  });

  // The published spec of Airbyte's Qonto connector (source-qonto 0.3.23) lists LABELS, not hosts, as the choices of `endpoint`; the connector turns them into
  // https://thirdparty.qonto.com/v2/ and a Stoplight mock, and sends the saved API key to either one. A closed list whose values are not hosts is harmless, except
  // under a name that the old name rule already treats as a target: that guard must not go away (review of 14 Dec 2026).
  it("keeps a closed list of labels a target when its name is one of a connection target, as in the published Qonto spec", () => {
    const k = fieldKindsFromSpec(
      spec({
        endpoint: { type: "string", enum: ["Production", "Test Mocked API Server"], title: "Endpoint" },
        server_region: { type: "string", enum: ["EU", "US"] },
        hosts: { type: "array", items: { type: "string", enum: ["Primary", "Backup"] } },
        ssl_server_mode: { type: "string", enum: ["require", "verify-full"] },
        replication_method: { type: "string", enum: ["Standard", "Full refresh"] },
        report_granularity: { type: "string", enum: ["day", "week", "month"] },
        api_key: { type: "string", airbyte_secret: true },
      })
    )!;
    for (const field of ["endpoint", "server_region", "hosts"]) {
      expect(k.get(`credentials.${field}`), field).toBe("selector");
    }
    // a name with no target in it stays harmless, and so does TLS material, as in the name rule
    for (const field of ["ssl_server_mode", "replication_method", "report_granularity"]) {
      expect(k.get(`credentials.${field}`), field).toBe("harmless");
    }
    const stored = {
      package: "airbyte/source-qonto",
      version: "0.3.23",
      credentials: { endpoint: "Production", api_key: "real-key" },
    };
    const moved = { ...stored, credentials: { endpoint: "Test Mocked API Server", api_key: MASKED_SECRET } };
    expect(changedConnectionTargets(moved, stored, k)).toEqual(["credentials.endpoint"]);
    expect(
      changedConnectionTargets({ ...stored, credentials: { ...stored.credentials, api_key: MASKED_SECRET } }, stored, k)
    ).toEqual([]);
  });

  // A stored config omits a field the connector gives a default, and the editor adds that default to the submission of any edit (a rename): the value did not
  // change, so it must not ask for the secrets again (review of 7 Dec 2026, Pipedrive).
  it("does not treat the default of the spec, filled in for an omitted field, as a change", () => {
    const k = fieldKindsFromSpec(
      spec({
        shop_domain: { type: "string", default: "shop.default.com" },
        replication_start_date: { type: "string", default: "2017-01-25 00:00:00Z" },
        retries: { type: "integer", default: 3 },
        api_key: { type: "string", airbyte_secret: true },
      })
    )!;
    const stored = service({ api_key: "real-key" });
    const submitted = (credentials: Record<string, any>) => ({
      ...stored,
      name: "renamed",
      credentials: { api_key: MASKED_SECRET, ...credentials },
    });
    // the default, added by the editor to a stored config that omits it
    expect(changedConnectionTargets(submitted({ shop_domain: "shop.default.com" }), stored, k)).toEqual([]);
    expect(
      changedTargetFieldsBetween(
        { ...stored, credentials: { api_key: "real-key", shop_domain: "shop.default.com" } },
        stored,
        k
      )
    ).toEqual([]);
    // another value is a change, and so is a stored value that differs from the default
    expect(changedConnectionTargets(submitted({ shop_domain: "attacker.example" }), stored, k)).toEqual([
      "credentials.shop_domain",
    ]);
    const storedWithValue = service({ api_key: "real-key", shop_domain: "shop.customer.com" });
    expect(
      changedConnectionTargets(
        { ...storedWithValue, credentials: { api_key: MASKED_SECRET, shop_domain: "shop.default.com" } },
        storedWithValue,
        k
      )
    ).toEqual(["credentials.shop_domain"]);
    // a default is for an OMITTED field: an empty string stored on purpose is not the default
    const storedEmpty = service({ api_key: "real-key", shop_domain: "" });
    expect(
      changedConnectionTargets(
        { ...storedEmpty, credentials: { api_key: MASKED_SECRET, shop_domain: "shop.default.com" } },
        storedEmpty,
        k
      )
    ).toEqual(["credentials.shop_domain"]);
  });

  // The default of a field is exempt only where the spec is unambiguous: the field is declared ONCE, outside any oneOf/anyOf branch. A field that appears in
  // branches (alone, repeated, or next to a default under the object's own `properties`) has a default that depends on the branch the stored config uses, and the
  // editor and the connection check do not apply the connector's defaults the same way: exempting any of them let a changed host pass with the saved token (reviews
  // of 7 Dec 2026, three rounds). The price is one more password entry when such a service is renamed.
  it("exempts a default only for a field declared once, outside every branch", () => {
    const A = "a.example.com";
    const kindsOf = (mode: Record<string, any>) =>
      fieldKindsFromSpec(
        spec({ mode: { type: "object", ...mode }, api_key: { type: "string", airbyte_secret: true } })
      )!;
    const stored = service({ mode: {}, api_key: "real-key" });
    const changed = (k: ReturnType<typeof kindsOf>, value: string) =>
      changedConnectionTargets(
        { ...stored, credentials: { mode: { endpoint: value }, api_key: MASKED_SECRET } },
        stored,
        k
      );
    const branches = (...endpoints: Array<Record<string, any>>) => ({
      oneOf: endpoints.map(endpoint => ({ properties: { endpoint } })),
    });

    // declared once, under the object's properties: the omitted field is the default (the editor fills it in)
    expect(changed(kindsOf({ properties: { endpoint: { type: "string", default: A } } }), A)).toEqual([]);
    // every declaration in a branch is a change, whatever the defaults say
    for (const [name, mode] of Object.entries({
      "one branch with a default": branches({ type: "string", default: A }),
      "two branches with the same default": branches({ type: "string", default: A }, { type: "string", default: A }),
      "two branches with different defaults": branches(
        { type: "string", default: A },
        { type: "string", default: "b.example.com" }
      ),
      "a default in one branch only": branches({ type: "string", default: A }, { type: "string" }),
      "a shared default, one branch repeating it, another constraining": {
        properties: { endpoint: { type: "string", default: A } },
        ...branches({ type: "string", default: A }, { type: "string", enum: [A, "b.example.com"] }),
      },
      "a shared default and a branch with another one": {
        properties: { endpoint: { type: "string", default: A } },
        ...branches({ type: "string", default: "b.example.com" }),
      },
      "a shared default and a branch that only constrains": {
        properties: { endpoint: { type: "string", default: A } },
        ...branches({ type: "string", const: A }),
      },
    })) {
      expect(changed(kindsOf(mode), A), name).toEqual(["credentials.mode.endpoint"]);
    }
    // another value of a field declared once is a change as before
    expect(changed(kindsOf({ properties: { endpoint: { type: "string", default: A } } }), "b.example.com")).toEqual([
      "credentials.mode.endpoint",
    ]);
  });

  it("does not treat a date as a target by its name, so changing one does not ask for the secrets again", () => {
    const k = fieldKindsFromSpec(
      spec({
        replication_start_date: { type: "string" },
        begin_time: { type: "string" },
        api_key: { type: "string", airbyte_secret: true },
      })
    )!;
    const stored = service({
      replication_start_date: "2020-01-01",
      begin_time: "2020-01-01T00:00:00",
      api_key: "real-key",
    });
    for (const change of [{ replication_start_date: "2021-01-01" }, { begin_time: "2021-01-01T00:00:00" }]) {
      expect(
        changedConnectionTargets(
          { ...stored, credentials: { ...stored.credentials, ...change, api_key: MASKED_SECRET } },
          stored,
          k
        ),
        JSON.stringify(change)
      ).toEqual([]);
    }
  });

  it("does not treat the reviewed harmless names as targets, though the name rule would have flagged one of them", () => {
    for (const change of [
      { server_time_zone: "Europe/Berlin" }, // "server"
      { client_id: "c2" },
      { username: "other" },
      { database: "other" },
    ]) {
      expect(changedConnectionTargets(submit(change), stored, kinds), JSON.stringify(change)).toEqual([]);
    }
    expect(changedConnectionTargets(submit({ server_time_zone: "Europe/Berlin" }), stored)).toEqual([
      "credentials.server_time_zone",
    ]);
  });

  it("looks into a oneOf option under the parent's path", () => {
    const tunnel = {
      credentials: { tunnel: { tunnel_host: "bastion.customer.com", tunnel_user: "u", tunnel_password: "p" } },
    };
    const moved = {
      credentials: { tunnel: { tunnel_host: "attacker.example", tunnel_user: "u", tunnel_password: MASKED_SECRET } },
    };
    expect(changedConnectionTargets(moved, tunnel, kinds)).toEqual(["credentials.tunnel.tunnel_host"]);
    const user = {
      credentials: { tunnel: { ...moved.credentials.tunnel, tunnel_host: "bastion.customer.com", tunnel_user: "v" } },
    };
    expect(changedConnectionTargets(user, tunnel, kinds)).toEqual([]);
  });

  it("leaves TLS material alone, as before", () => {
    expect(changedConnectionTargets(submit({ sslServerCA: "-----BEGIN-----" }), stored, kinds)).toEqual([]);
  });

  it("falls back to the name rule for a field the spec does not know, and for a service with no spec", () => {
    expect(changedConnectionTargets(submit({ legacy_url: "https://attacker.example" }), stored, kinds)).toEqual([
      "credentials.legacy_url",
    ]);
    expect(changedConnectionTargets(submit({ legacy_note: "x" }), stored, kinds)).toEqual([]);
    expect(changedConnectionTargets(submit({ shop: "attacker.example" }), stored, undefined)).toEqual([
      "credentials.shop",
    ]);
    expect(changedConnectionTargets(submit({ store_front: "attacker.example" }), stored, undefined)).toEqual([]);
  });

  it("does not look at a service that is a known destination type: its schema decides", () => {
    const pg = { destinationType: "postgres", host: "db.customer.com", password: "real" };
    expect(changedConnectionTargets({ ...pg, host: "attacker.example", password: MASKED_SECRET }, pg, kinds)).toEqual([
      "host",
    ]);
  });
});

describe("the other checks use the same kinds", () => {
  it("assertSecretsStayWithTarget refuses a changed free-form field with the stored secret kept, and accepts a date", () => {
    const patch = { credentials: { store_front: "attacker.example" } };
    const merged = { ...stored, credentials: { ...stored.credentials, ...patch.credentials } };
    expect(() => assertSecretsStayWithTarget(stored, patch, merged, ["credentials.api_key"], kinds)).toThrow(
      /credentials\.store_front changed/
    );
    expect(() => assertSecretsStayWithTarget(stored, patch, merged, ["credentials.api_key"])).not.toThrow();
    const dated = { credentials: { start_date: "2025-01-01" } };
    expect(() =>
      assertSecretsStayWithTarget(
        stored,
        dated,
        { ...stored, credentials: { ...stored.credentials, ...dated.credentials } },
        ["credentials.api_key"],
        kinds
      )
    ).not.toThrow();
  });

  it("changedTargetFieldsBetween sees the same fields", () => {
    const merged = { ...stored, credentials: { ...stored.credentials, store_front: "attacker.example" } };
    expect(changedTargetFieldsBetween(merged, stored, kinds)).toEqual(["credentials.store_front"]);
    expect(changedTargetFieldsBetween(merged, stored)).toEqual([]);
  });

  it("unmaskSecretsFromOriginal refuses to restore the stored secret into a changed free-form field", () => {
    expect(() => unmaskSecretsFromOriginal(submit({ store_front: "attacker.example" }), stored, stored, kinds)).toThrow(
      /credentials\.store_front changed/
    );
    expect(unmaskSecretsFromOriginal(submit({ start_date: "2025-01-01" }), stored, stored, kinds)).toMatchObject({
      credentials: { api_key: "real-key", start_date: "2025-01-01" },
    });
  });
});
