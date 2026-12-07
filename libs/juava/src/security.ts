const crypto = require("crypto");

export const idHash32MaxValue = 2147483647;

const defaultSeed = "dea42a58-acf4-45af-85bb-e77e94bd5025";

const globalSeed: string[] = (
  process.env.GLOBAL_HASH_SECRET ||
  process.env.CONSOLE_TOKEN_SECRET ||
  process.env.ROTOR_TOKEN_SECRET ||
  defaultSeed
)
  .split(",")
  .map(s => s.trim());

function hashInternal(secret: string, randomSeed: string, globalSeed: string) {
  return `${randomSeed}.${hash("sha512", secret + randomSeed + globalSeed)}`;
}

export function hash(algorithm: string, value: string): string {
  const hash = crypto.createHash(algorithm);
  hash.update(value);
  return hash.digest("hex");
}

export function int32Hash(value) {
  // Hash the value using SHA-256 (or another algorithm if desired)
  const h = hash("sha256", value);

  // Convert the first 8 characters of the hash (or more) to an integer
  return parseInt(h.substring(0, 8), 16) % idHash32MaxValue;
}

export function hint(key: string) {
  return key.substring(0, 3) + "*" + key.substring(key.length - 3);
}

export function createHash(secret: string): string {
  const randomSeed = crypto.randomBytes(16).toString("hex");
  return hashInternal(secret, randomSeed, globalSeed[0]);
}

/**
 * True when both strings are equal, in a time that does not depend on how much of them matches. A compare with === stops at
 * the first different character, and the time it takes tells a caller how many leading characters of a token were right.
 * Both strings are hashed first: the digests have the same length whatever the strings are, so the length of a token does not
 * show either.
 */
export function safeEqual(a: string, b: string): boolean {
  // utf16le keeps every code unit: the default UTF-8 turns a lone surrogate into U+FFFD, and two different strings would
  // get the same digest
  const digest = (value: string) => crypto.createHash("sha256").update(value, "utf16le").digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

export function checkRawToken(hashOrPlain: string, secret: string): boolean {
  return safeEqual(secret, hashOrPlain);
}

export function checkHash(hash: string, secret: string): boolean {
  if (hash.indexOf(".") < 0) {
    // the value is a configured credential (a raw token where a salted hash was expected): never print it
    console.error("Invalid auth token: it should be in the format ${salt}.${hash}. The value is not logged");
    return false;
  }
  const [randomSeed] = hash.split(".");
  return globalSeed.find(seed => safeEqual(hash, hashInternal(secret, randomSeed, seed))) !== undefined;
}

export function isValidSecret(secret: string): boolean {
  return secret.length >= 8 && /^[a-zA-Z0-9-_]+$/.test(secret);
}

export type Authorizer = (secret: string) => boolean;

/**
 * Creates an authorizer against a string that contains a comma separated list of
 * tokens. Each token can be a plain string or a hash of a string. The hash is
 * something that contains '.'.
 */
export function createAuthorized(
  tokens: string,
  checkFunc: (hashOrPlain: string, secret: string) => boolean
): Authorizer {
  // An empty / whitespace-only token list authorizes nobody. Without this guard
  // `"".split(",")` is `[""]`, which would match a caller-supplied empty secret
  // — a foot-gun for `if (bearer && authorize(bearer))` patterns.
  const items = tokens
    .split(",")
    .map(tok => tok.trim())
    .filter(tok => tok.length > 0);
  if (items.length === 0) {
    return () => false;
  }
  const authorizers = items.map(hashOrPlain => (secret: string) => checkFunc(hashOrPlain, secret));
  return (secret: string) => authorizers.find(auth => auth(secret)) !== undefined;
}

export function encrypt(secret: string, iv: string, value: string): string {
  const cipher = crypto.createCipheriv("aes-256-ctr", Buffer.from(secret), Buffer.from(iv));
  const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
  return encrypted.toString("hex");
}

export function decrypt(secret: string, iv: string, value: string): string {
  const decipher = crypto.createDecipheriv("aes-256-ctr", Buffer.from(secret), Buffer.from(iv));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(value, "hex")), decipher.final()]);
  return decrypted.toString();
}

export function hideSensitiveInfo(url: string) {
  try {
    const parsedUrl = new URL(url);
    parsedUrl.password = "****";
    return parsedUrl.toString();
  } catch (e) {
    return "***";
  }
}
