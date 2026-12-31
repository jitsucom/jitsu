import type { AnalyticsServerEvent } from "@jitsu/protocols/analytics";
import type { Geo } from "@jitsu/protocols/functions";
import { describe, expect, test, vi } from "vitest";
import BrazeDestination from "../src/functions/braze-destination";

type Request = { url: string; body: any };

async function sendIdentify(traits: Record<string, any>, geo?: Geo): Promise<Request[]> {
  const requests: Request[] = [];
  const event: AnalyticsServerEvent = {
    type: "identify",
    messageId: "message-id",
    userId: "user-1",
    timestamp: "2026-07-14T12:00:00.000Z",
    traits,
    context: {},
  };

  await BrazeDestination(event, {
    props: {
      endpoint: "US-01 : dashboard-01.braze.com",
      apiKey: "api-key",
    },
    geo,
    fetch: async (url: string, opts?: { body?: string }) => {
      requests.push({ url, body: JSON.parse(opts?.body as string) });
      return new Response("{}", { status: 201 });
    },
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    },
  } as any);

  return requests;
}

const germany: Geo = {
  country: { code: "DE", name: "Deutschland", isEU: true },
  city: { name: "Berlin" },
  location: { latitude: 52.52, longitude: 13.4, timezone: "Europe/Berlin" },
};

describe("Braze identify country", () => {
  test("sends the ISO country code from geo, not the localized name", async () => {
    const requests = await sendIdentify({ email: "user@example.com", firstName: "Ada" }, germany);

    expect(requests).toEqual([
      {
        url: "https://rest.iad-01.braze.com/users/track",
        body: {
          attributes: [
            {
              external_id: "user-1",
              email: "user@example.com",
              country: "DE",
              current_location: { latitude: 52.52, longitude: 13.4 },
              first_name: "Ada",
              time_zone: "Europe/Berlin",
              _update_existing_only: false,
            },
          ],
        },
      },
    ]);
  });

  test("a country in traits wins over the one from geo", async () => {
    const requests = await sendIdentify({ country: "FR" }, germany);

    expect(requests[0].body.attributes[0].country).toBe("FR");
  });

  test("sends no country without geo", async () => {
    const requests = await sendIdentify({ email: "user@example.com" });

    expect(requests[0].body.attributes[0]).not.toHaveProperty("country");
  });
});
