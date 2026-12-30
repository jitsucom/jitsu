// JITSU-416: shared fixtures for the tests of function fetch logs that rotor writes from another process.

export const MARKER = "s3cr3t-JITSU416-marker";

/** An http-request log entry as a functions server on a version before JITSU-416 sends it. */
export function legacyHttpRequestLog(functionType: string) {
  return {
    level: "info",
    functionId: "fn1",
    functionType,
    timestamp: new Date().toISOString(),
    message: {
      type: "http-request",
      functionId: "fn1",
      functionType,
      url: `https://api.example.com/v1/${MARKER}?api_key=${MARKER}`,
      method: "POST",
      body: JSON.stringify({ password: MARKER }),
      headers: { "X-Api-Key": MARKER },
      event: { email: MARKER },
      status: 401,
      statusText: MARKER,
      response: { error: MARKER },
      elapsedMs: 7,
    },
  };
}

/** What may be stored of legacyHttpRequestLog(functionType).message. */
export function reducedHttpRequestLog(functionType: string) {
  return {
    type: "http-request",
    functionId: "fn1",
    functionType,
    host: "api.example.com",
    method: "POST",
    status: 401,
    elapsedMs: 7,
  };
}
