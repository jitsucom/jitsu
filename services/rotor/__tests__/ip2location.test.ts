import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { initIP2LocationClient, mapApiResult, mapDatabaseResult } from "../src/lib/ip2location";

const dbPath = process.env.IP2LOCATION_TEST_DB_PATH;
const asnDbPath = process.env.IP2LOCATION_TEST_ASN_DB_PATH;
const hasDatabases = !!dbPath && !!asnDbPath && existsSync(dbPath) && existsSync(asnDbPath);

const notApplicable =
  "This method is not applicable for current IP2Location binary data file. Please upgrade your subscription package to install new data file.";

function record(overrides: Record<string, string | number>) {
  return {
    ip: "8.8.8.8",
    ipNo: "134744072",
    countryShort: "-",
    countryLong: "-",
    region: "-",
    city: "-",
    isp: notApplicable,
    domain: notApplicable,
    zipCode: "-",
    latitude: 0,
    longitude: 0,
    timeZone: "-",
    asn: "-",
    as: "-",
    ...overrides,
  } as any;
}

describe("IP2Location result mapping", () => {
  it("maps DB11 and ASN records to the Geo structure", () => {
    const geo = mapDatabaseResult(
      record({
        countryShort: "US",
        countryLong: "United States of America",
        region: "California",
        city: "Mountain View",
        zipCode: "94043",
        latitude: 37.386051,
        longitude: -122.083847,
        timeZone: "-08:00",
      }),
      record({ asn: "15169", as: "Google LLC" })
    );
    expect(geo).toEqual({
      country: { code: "US", name: "United States of America", isEU: false },
      region: { code: "California", name: "California" },
      city: { name: "Mountain View" },
      postalCode: { code: "94043" },
      location: { latitude: 37.386051, longitude: -122.083847, timezone: "-08:00" },
      provider: { as: { num: 15169, name: "Google LLC" } },
    });
  });

  it("marks EU countries and skips missing fields", () => {
    const geo = mapDatabaseResult(
      record({ countryShort: "DE", countryLong: "Germany", latitude: 51.5, longitude: 10 }),
      undefined
    );
    expect(geo.country).toEqual({ code: "DE", name: "Germany", isEU: true });
    expect(geo.region).toBeUndefined();
    expect(geo.city).toBeUndefined();
    expect(geo.provider).toBeUndefined();
  });

  it("returns an empty result for private, invalid or unsupported addresses", () => {
    expect(mapDatabaseResult(record({}), record({}))).toEqual({});
    expect(
      mapDatabaseResult(record({ countryShort: "INVALID_IP_ADDRESS" }), record({ asn: "INVALID_IP_ADDRESS" }))
    ).toEqual({});
    expect(mapDatabaseResult(record({ countryShort: "IPV6_NOT_SUPPORTED" }), undefined)).toEqual({});
  });

  it("maps an IP2Location.io API response", () => {
    expect(
      mapApiResult({
        country_code: "FR",
        country_name: "France",
        region_name: "Ile-de-France",
        city_name: "Paris",
        latitude: 48.85,
        longitude: 2.35,
        zip_code: "75000",
        time_zone: "+01:00",
        asn: "3215",
        as: "Orange S.A.",
      })
    ).toEqual({
      country: { code: "FR", name: "France", isEU: true },
      region: { code: "Ile-de-France", name: "Ile-de-France" },
      city: { name: "Paris" },
      postalCode: { code: "75000" },
      location: { latitude: 48.85, longitude: 2.35, timezone: "+01:00" },
      provider: { as: { num: 3215, name: "Orange S.A." } },
    });
  });
});

describe("IP2Location resolver", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns an empty result when nothing is configured", async () => {
    const resolver = await initIP2LocationClient({});
    expect(await resolver.resolve("8.8.8.8")).toEqual({});
  });

  it("returns an empty result when the database file does not exist", async () => {
    const resolver = await initIP2LocationClient({ dbPath: "/nonexistent/IP2LOCATION-DB11.BIN" });
    expect(await resolver.resolve("8.8.8.8")).toEqual({});
  });

  it("calls the IP2Location.io API with a bearer token", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        country_code: "US",
        country_name: "United States of America",
        asn: "15169",
        as: "Google LLC",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const resolver = await initIP2LocationClient({ apiKey: "test-key" });
    const geo = await resolver.resolve("9.9.9.9");
    expect(geo.country?.code).toBe("US");
    expect(geo.provider?.as?.num).toBe(15169);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(String(url)).toBe("https://api.ip2location.io/?ip=9.9.9.9");
    expect(init.headers).toEqual({ Authorization: "Bearer test-key" });
  });

  it("calls the IP2Location.io API without credentials when enabled without a key", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ country_code: "AU" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const resolver = await initIP2LocationClient({ useApi: true });
    expect((await resolver.resolve("1.1.1.1")).country?.code).toBe("AU");
    const [, init] = fetchMock.mock.calls[0] as any;
    expect(init.headers).toEqual({});
  });

  it("returns an empty result on API errors and skips invalid addresses", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { error_code: 10000, error_message: "Invalid API key." } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const resolver = await initIP2LocationClient({ apiKey: "bad-key" });
    expect(await resolver.resolve("5.5.5.5")).toEqual({});
    expect(await resolver.resolve("not-an-ip")).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe.skipIf(!hasDatabases)("with IP2Location databases", () => {
    it("resolves IPv4 and IPv6 addresses from DB11 and ASN databases", async () => {
      const resolver = await initIP2LocationClient({ dbPath, asnDbPath });
      const geo = await resolver.resolve("8.8.8.8");
      expect(geo.country?.code).toBe("US");
      expect(geo.city?.name).toBe("Mountain View");
      expect(geo.provider?.as?.num).toBe(15169);
      const geo6 = await resolver.resolve("2404:6800:4001:801::200e");
      expect(geo6.provider?.as?.name).toBe("Google LLC");
      expect(await resolver.resolve("127.0.0.1")).toEqual({});
      expect(await resolver.resolve("not-an-ip")).toEqual({});
    });
  });
});
