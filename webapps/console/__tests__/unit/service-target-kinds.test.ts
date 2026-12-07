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
      "credentials.host_choice": "harmless", // a closed list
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
      { host_choice: "us.example.com" }, // a host-like name, but a closed list
      { port: 6543 },
      { use_ssl: true },
    ]) {
      expect(changedConnectionTargets(submit(change), stored, kinds), JSON.stringify(change)).toEqual([]);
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
