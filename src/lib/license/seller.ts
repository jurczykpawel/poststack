// The official seller's endpoints. Licenses are always verified against these: the seller id in
// the URL is what binds a token to that seller (claims carry no seller field).

export const LICENSE_JWKS_URL = "https://sellf.techskills.academy/api/licenses/jwks?seller=83789f79-bdd7-4918-af1f-e56325fa5070";

/** Revocation list (CRL): how a refunded or revoked token is turned off (verification is offline). */
export const LICENSE_REVOCATION_URL = "https://sellf.techskills.academy/api/licenses/revoked?seller=83789f79-bdd7-4918-af1f-e56325fa5070";
