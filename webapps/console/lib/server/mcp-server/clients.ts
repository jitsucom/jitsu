import type { PrismaClient } from "@prisma/client";
import { checkHash, createHash, randomId } from "juava";

// A public client (RFC 7591 token_endpoint_auth_method "none", RFC 6749 §2.1) has no secret, so there is nothing to hash.
// The column is required and there is no migration for it, so such a client is marked by this value instead. It has no "."
// that every real hash has ("<salt>.<hash>"), so it can never equal a hash, and verifyCredentials checks for it before it
// ever calls checkHash. Authentication of a public client is the mandatory PKCE S256 check at the token endpoint.
export const PUBLIC_CLIENT_MARKER = "public-client-no-secret";

export type ClientAuthMethod = "client_secret_post" | "none";

export function isPublicClient(client: { clientSecretHash: string }): boolean {
  return client.clientSecretHash === PUBLIC_CLIENT_MARKER;
}

export type RegisteredClient = {
  clientId: string;
  clientSecret?: string; // plaintext — returned only at registration time, and never for a public client
  authMethod: ClientAuthMethod;
  name: string;
  redirectUris: string[];
  createdAt: Date;
};

// Thin CRUD + secret hashing for OAuthClient rows. Used by OAuthHandlers.
// DI: takes the prisma client in the constructor; never reaches for db.prisma().
export class OAuthClientsRepo {
  constructor(private readonly prisma: PrismaClient) {}

  async register(
    name: string,
    redirectUris: string[],
    authMethod: ClientAuthMethod = "client_secret_post"
  ): Promise<RegisteredClient> {
    if (!name?.trim()) throw new Error("client_name is required");
    if (!redirectUris.length) throw new Error("redirect_uris must contain at least one URI");
    for (const uri of redirectUris) {
      try {
        // Basic sanity check; consent-time check is the real security gate.
        new URL(uri);
      } catch {
        throw new Error(`Invalid redirect_uri: ${uri}`);
      }
    }
    const clientSecret = authMethod === "none" ? undefined : randomId({ digits: 48, strongRandom: true });
    const row = await this.prisma.oAuthClient.create({
      data: {
        clientSecretHash: clientSecret === undefined ? PUBLIC_CLIENT_MARKER : createHash(clientSecret),
        name: name.trim().slice(0, 200),
        redirectUris,
      },
    });
    return {
      clientId: row.id,
      clientSecret,
      authMethod,
      name: row.name,
      redirectUris: row.redirectUris,
      createdAt: row.createdAt,
    };
  }

  async findById(clientId: string) {
    return this.prisma.oAuthClient.findUnique({ where: { id: clientId } });
  }

  // Returns the client if both id and secret match, otherwise undefined. A public client has no secret: it is accepted by
  // id alone (a secret sent for it is ignored), and the caller must still verify PKCE. A confidential client with a
  // missing secret is refused. Pure validation — no side effects.
  async verifyCredentials(clientId: string, clientSecret?: string) {
    const client = await this.findById(clientId);
    if (!client) return undefined;
    if (isPublicClient(client)) return client;
    if (!clientSecret) return undefined;
    return checkHash(client.clientSecretHash, clientSecret) ? client : undefined;
  }
}
