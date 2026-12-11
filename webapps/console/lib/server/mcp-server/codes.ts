import { randomId } from "juava";
import type { KvStore } from "../kv";

const PREFIX = "oauth:code:";
const TTL_MS = 60 * 1000;

export type CodePayload = {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string; // PKCE S256 challenge from the authorize request
  codeChallengeMethod: "S256"; // we don't accept "plain"
  readOnly?: boolean; // the user approved read-only access: the tokens get the analyst role
  createdAt: number;
};

// One-shot OAuth authorization codes. The KV's atomic `getDel` is what makes
// consumption safe: two concurrent /oauth/token requests for the same code
// will see at most one row, so a code can never be exchanged twice.
export class OAuthCodesRepo {
  constructor(private readonly kv: KvStore) {}

  async issueCode(payload: Omit<CodePayload, "createdAt">): Promise<string> {
    const code = randomId({ digits: 48, strongRandom: true });
    await this.kv.set(PREFIX + code, { ...payload, createdAt: Date.now() } satisfies CodePayload, {
      ttlMs: TTL_MS,
    });
    return code;
  }

  // Reads a code without using it up, so the caller can check the client, the redirect URI and the PKCE proof first. A
  // request that fails those checks must not burn the code: a public client is identified by its id alone, so anyone who
  // knows a code could otherwise make the real client's exchange fail. consumeCode is still what makes it one-shot.
  async peekCode(code: string): Promise<CodePayload | undefined> {
    return this.kv.get<CodePayload>(PREFIX + code);
  }

  async consumeCode(code: string): Promise<CodePayload | undefined> {
    return this.kv.getDel<CodePayload>(PREFIX + code);
  }
}
