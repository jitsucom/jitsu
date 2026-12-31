import { IP2Location } from "ip2location-nodejs";
import { Geo } from "@jitsu/protocols/analytics";
import NodeCache from "node-cache";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { getLog } from "juava";
import { getServerEnv } from "../serverEnv";
import { GeoResolver, initMaxMindClient } from "./maxmind";

const log = getLog("ip2location");

const serverEnv = getServerEnv();

const geoIpCache = new NodeCache({ stdTTL: 60 * 5, checkperiod: 60, useClones: false });

const defaultApiUrl = "https://api.ip2location.io/";
const apiTimeoutMs = 5000;

const DummyResolver: GeoResolver = {
  resolve: async (ip: string) => {
    return {};
  },
};

// EU member states, used to fill country.isEU the same way MaxMind does
const euCountries = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
]);

type IP2LocationRecord = ReturnType<IP2Location["getAll"]>;

// Missing fields are returned as "-", and errors (invalid address, IPv6 address in an IPv4
// database, field not available in this database) as upper case messages
function clean(value: string | number | undefined): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const str = String(value).trim();
  if (
    str === "" ||
    str === "-" ||
    str === "?" ||
    /^[A-Z]+(_[A-Z]+)+$/.test(str) ||
    str.startsWith("This method is not applicable")
  ) {
    return undefined;
  }
  return str;
}

// Valid country codes are two upper case letters, anything else is a missing value or an error message
function cleanCountryCode(value: string | undefined): string | undefined {
  const str = clean(value);
  return str !== undefined && /^[A-Z]{2}$/.test(str) ? str : undefined;
}

function toNumber(value: string | number | undefined): number | undefined {
  const str = clean(value);
  if (str === undefined) {
    return undefined;
  }
  const num = Number(str);
  return Number.isFinite(num) ? num : undefined;
}

export function mapDatabaseResult(city: IP2LocationRecord | undefined, asn: IP2LocationRecord | undefined): Geo {
  const geo: Geo = {};
  const countryCode = cleanCountryCode(city?.countryShort);
  if (city && countryCode) {
    geo.country = {
      code: countryCode,
      name: clean(city.countryLong) ?? countryCode,
      isEU: euCountries.has(countryCode),
    };
    const region = clean(city.region);
    if (region) {
      // IP2Location returns the region name, not the ISO 3166-2 code
      geo.region = { code: region, name: region };
    }
    const cityName = clean(city.city);
    if (cityName) {
      geo.city = { name: cityName };
    }
    const zip = clean(city.zipCode);
    if (zip) {
      geo.postalCode = { code: zip };
    }
    const latitude = toNumber(city.latitude);
    const longitude = toNumber(city.longitude);
    if (latitude !== undefined && longitude !== undefined) {
      const timezone = clean(city.timeZone);
      geo.location = {
        latitude,
        longitude,
        ...(timezone ? { timezone } : {}),
      };
    }
  }
  const asnNumber = toNumber(asn?.asn);
  const asName = clean(asn?.as);
  if (asnNumber !== undefined || asName) {
    geo.provider = {
      as: {
        ...(asnNumber !== undefined ? { num: asnNumber } : {}),
        ...(asName ? { name: asName } : {}),
      },
    };
  }
  return geo;
}

type ApiResponse = {
  country_code?: string;
  country_name?: string;
  region_name?: string;
  city_name?: string;
  latitude?: number;
  longitude?: number;
  zip_code?: string;
  time_zone?: string;
  asn?: string;
  as?: string;
  error?: { error_code?: number; error_message?: string };
};

export function mapApiResult(data: ApiResponse): Geo {
  const geo: Geo = {};
  const countryCode = cleanCountryCode(data.country_code);
  if (countryCode) {
    geo.country = {
      code: countryCode,
      name: clean(data.country_name) ?? countryCode,
      isEU: euCountries.has(countryCode),
    };
    const region = clean(data.region_name);
    if (region) {
      geo.region = { code: region, name: region };
    }
    const cityName = clean(data.city_name);
    if (cityName) {
      geo.city = { name: cityName };
    }
    const zip = clean(data.zip_code);
    if (zip) {
      geo.postalCode = { code: zip };
    }
    if (typeof data.latitude === "number" && typeof data.longitude === "number") {
      const timezone = clean(data.time_zone);
      geo.location = {
        latitude: data.latitude,
        longitude: data.longitude,
        ...(timezone ? { timezone } : {}),
      };
    }
  }
  const asnNumber = toNumber(data.asn);
  const asName = clean(data.as);
  if (asnNumber !== undefined || asName) {
    geo.provider = {
      as: {
        ...(asnNumber !== undefined ? { num: asnNumber } : {}),
        ...(asName ? { name: asName } : {}),
      },
    };
  }
  return geo;
}

function openDatabase(path: string | undefined, name: string): IP2Location | undefined {
  if (!path) {
    return undefined;
  }
  if (!existsSync(path)) {
    log.atError().log(`IP2Location ${name} database not found: ${path}`);
    return undefined;
  }
  try {
    const db = new IP2Location();
    db.open(path);
    log.atInfo().log(`Loaded IP2Location ${name} database: ${path}`);
    return db;
  } catch (e: any) {
    log.atError().log(`Failed to open IP2Location ${name} database ${path}: ${e.message}`);
    return undefined;
  }
}

function withCache(lookup: (ip: string) => Promise<Geo>): GeoResolver {
  return {
    resolve: async (ip: string) => {
      if (!ip) {
        return {};
      }
      const cached = geoIpCache.get(ip);
      if (cached) {
        geoIpCache.ttl(ip);
        return cached as Geo;
      }
      const geo = await lookup(ip);
      geoIpCache.set(ip, geo);
      return geo;
    },
  };
}

export async function initIP2LocationClient(opts: {
  dbPath?: string;
  asnDbPath?: string;
  apiKey?: string;
  apiUrl?: string;
  useApi?: boolean;
}): Promise<GeoResolver> {
  const cityDb = openDatabase(opts.dbPath, "DB11");
  const asnDb = openDatabase(opts.asnDbPath, "ASN");

  if (cityDb || asnDb) {
    return withCache(async ip => {
      try {
        if (!isIP(ip)) {
          return {};
        }
        return mapDatabaseResult(cityDb ? cityDb.getAll(ip) : undefined, asnDb ? asnDb.getAll(ip) : undefined);
      } catch (e: any) {
        log.atDebug().log(`Failed to resolve geo for ${ip}: ${e.message}`);
        return {};
      }
    });
  }

  if (opts.useApi || opts.apiKey) {
    const apiUrl = opts.apiUrl || defaultApiUrl;
    log.atInfo().log(`Using IP2Location.io API for geo resolution${opts.apiKey ? "" : " (without API key)"}`);
    return withCache(async ip => {
      if (!isIP(ip)) {
        return {};
      }
      try {
        const url = new URL(apiUrl);
        url.searchParams.set("ip", ip);
        const res = await fetch(url, {
          headers: opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {},
          signal: AbortSignal.timeout(apiTimeoutMs),
        });
        const data = (await res.json()) as ApiResponse;
        if (!res.ok || data.error) {
          log.atDebug().log(`Failed to resolve geo for ${ip}: ${data.error?.error_message ?? res.status}`);
          return {};
        }
        return mapApiResult(data);
      } catch (e: any) {
        log.atDebug().log(`Failed to resolve geo for ${ip}: ${e.message}`);
        return {};
      }
    });
  }

  log
    .atWarn()
    .log(
      "GEO_PROVIDER is ip2location, but none of IP2LOCATION_DB_PATH, IP2LOCATION_ASN_DB_PATH, IP2LOCATION_API_KEY or IP2LOCATION_API is set. GeoIP resolution will not work."
    );
  return DummyResolver;
}

function initDefaultMaxMind(): Promise<GeoResolver> {
  return initMaxMindClient({
    licenseKey: serverEnv.MAXMIND_LICENSE_KEY,
    url: serverEnv.MAXMIND_URL,
    s3Bucket: serverEnv.MAXMIND_S3_BUCKET,
  });
}

/**
 * Creates the geo resolver based on GEO_PROVIDER. MaxMind stays the default.
 */
export async function initGeoResolver(): Promise<GeoResolver> {
  const provider = (serverEnv.GEO_PROVIDER || "maxmind").trim().toLowerCase();
  switch (provider) {
    case "ip2location":
      return initIP2LocationClient({
        dbPath: serverEnv.IP2LOCATION_DB_PATH,
        asnDbPath: serverEnv.IP2LOCATION_ASN_DB_PATH,
        apiKey: serverEnv.IP2LOCATION_API_KEY,
        apiUrl: serverEnv.IP2LOCATION_API_URL,
        useApi: ["1", "true", "yes"].includes((serverEnv.IP2LOCATION_API || "").trim().toLowerCase()),
      });
    case "maxmind":
      return initDefaultMaxMind();
    default:
      log.atWarn().log(`Unknown GEO_PROVIDER "${provider}". Falling back to MaxMind.`);
      return initDefaultMaxMind();
  }
}
