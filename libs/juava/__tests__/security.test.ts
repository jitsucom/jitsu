import crypto from "crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createHash, createAuthorized, checkHash, checkRawToken, safeEqual } from "../src/security";

test("security", () => {
  const password = "secretPassword";
  const hashResult = createHash(password);
  console.log("Hash result = " + hashResult);
  expect(checkHash(hashResult, password)).toBe(true);
  expect(checkHash(hashResult.substring(2), password)).toBe(false);
});

test("authorizer", () => {
  const hashedSecret = "215ef940-8f78-42bf-ab36-185090b9b62e";
  const plaintextSecret = "af0e7958-5a10-4264-af4e-2516a630b602";
  let auth = createAuthorized(createHash(hashedSecret), checkHash);
  expect(auth(plaintextSecret)).toBe(false);
  expect(auth(hashedSecret)).toBe(true);
  expect(auth("wrong")).toBe(false);

  auth = createAuthorized(plaintextSecret, checkRawToken);
  expect(auth(plaintextSecret)).toBe(true);
  expect(auth(hashedSecret)).toBe(false);
  expect(auth("wrong")).toBe(false);
});

// A token that is compared with === leaks, through the time the compare takes, how many leading characters were right.
describe("constant time compares", () => {
  afterEach(() => vi.restoreAllMocks());

  test("safeEqual says whether two strings are equal, whatever their length", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("", "")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("abcd", "abc")).toBe(false);
    expect(safeEqual("abc", "")).toBe(false);
    expect(safeEqual("päss", "päss")).toBe(true);
    expect(safeEqual("päss", "pass")).toBe(false);
  });

  // These spy tests pin that the comparison goes through crypto.timingSafeEqual, which catches a revert to ===. They cannot
  // prove the property itself: a function that calls it and then returns a === b would pass, and importing the function by name
  // instead of through the crypto module would fail them. Constant time is not something a unit test can show.
  test("checkRawToken compares through crypto.timingSafeEqual", () => {
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    expect(checkRawToken("plain-token-1", "plain-token-1")).toBe(true);
    expect(checkRawToken("plain-token-1", "plain-token-2")).toBe(false);
    expect(checkRawToken("plain-token-1", "short")).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test("checkHash compares through crypto.timingSafeEqual", () => {
    const hashed = createHash("a-secret");
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    expect(checkHash(hashed, "a-secret")).toBe(true);
    expect(checkHash(hashed, "another-secret")).toBe(false);
    expect(spy).toHaveBeenCalled();
  });

  // Node turns a lone UTF-16 surrogate into U+FFFD when it encodes a string as UTF-8, so two different strings would have
  // the same digest. The compare has to be exact for every string a caller can send.
  test("two strings that differ only by a lone surrogate are different", () => {
    expect(safeEqual("tok\uD800", "tok\uFFFD")).toBe(false);
    expect(safeEqual("tok\uDC00", "tok\uD800")).toBe(false);
    expect(safeEqual("tok\uD800", "tok\uD800")).toBe(true);
    expect(safeEqual("a\u{1F600}", "a\u{1F600}")).toBe(true);
    expect(checkRawToken("tok\uFFFD", "tok\uD800")).toBe(false);
  });

  test("an empty secret matches nothing but an empty token", () => {
    expect(checkRawToken("plain-token-1", "")).toBe(false);
    expect(checkHash(createHash("a-secret"), "")).toBe(false);
  });
});
