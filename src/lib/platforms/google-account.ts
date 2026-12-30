/** Google account id (`sub`) of the ID token from a code exchange. The token comes straight from Google
 *  over HTTPS, so its signature is not checked. Unreadable or missing gives no value. */
export function googleAccountId(idToken: unknown): string | undefined {
  try {
    const { sub } = JSON.parse(Buffer.from(String(idToken).split(".")[1]!, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof sub === "string" && sub ? sub : undefined;
  } catch {
    return undefined;
  }
}
