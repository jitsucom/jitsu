import { safeEqual } from "juava";

export function authorizeSyncctl(
  authorization: string | undefined,
  keys: readonly string[] | undefined,
  { allowRaw = false } = {}
): boolean {
  if (!authorization || !keys) return false;
  const bearer = authorization.startsWith("Bearer ");
  if (!bearer && !allowRaw) return false;
  const token = bearer ? authorization.slice(7) : authorization;
  return !!token && keys.some(key => safeEqual(token, key));
}
