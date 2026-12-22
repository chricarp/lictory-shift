import { generateKeyPairSync, sign } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

type Answers = {
  /** Claims of the ID token. Undefined leaves one out. */
  token?: Record<string, unknown>;
  /** What userinfo says, or null when the provider has none. */
  userinfo?: Record<string, unknown> | null;
  tamper?: "state" | "signature";
};

/** An identity provider in memory: hand `fetch` to the hub in place of the network. */
export function identityProvider(issuer: string, clientId: string) {
  const okta = issuer.includes(".okta.");
  let idToken = "";
  let userinfo: Record<string, unknown> | null = null;
  return {
    async fetch(url: URL): Promise<Response> {
      if (url.href.endsWith("/.well-known/openid-configuration"))
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          userinfo_endpoint: `${issuer}/userinfo`,
          id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: ["openid", "email", "profile", ...(okta ? ["groups"] : [])],
        });
      if (url.href === `${issuer}/keys`)
        return Response.json({
          keys: [{ ...publicKey.export({ format: "jwk" }), kid: "1", alg: "RS256" }],
        });
      if (url.href === `${issuer}/token`)
        return Response.json({ id_token: idToken, token_type: "Bearer", access_token: "access" });
      if (url.href === `${issuer}/userinfo`)
        return userinfo ? Response.json(userinfo) : new Response(null, { status: 503 });
      throw new Error(`Unexpected request to ${url}`);
    },
    /** Signs somebody in at the provider. Returns the query it sends the browser back with. */
    answer(authorize: string, { token, userinfo: more = null, tamper }: Answers) {
      const asked = new URL(authorize).searchParams;
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer,
        aud: clientId,
        iat: now,
        exp: now + 60,
        nonce: asked.get("nonce"),
        ...token,
      };
      const signed = `${encode({ alg: "RS256", kid: "1" })}.${encode(claims)}`;
      const signature = sign("RSA-SHA256", Buffer.from(signed), privateKey);
      if (tamper === "signature") signature[0] = signature[0]! ^ 1;
      idToken = `${signed}.${signature.toString("base64url")}`;
      const scopes = asked.get("scope")!.split(" ");
      if (!okta && scopes.includes("groups"))
        throw new Error("This provider knows no scope groups");
      userinfo = more;
      // Okta says nothing about groups to whoever did not ask.
      if (more && okta && !scopes.includes("groups")) userinfo = { ...more, groups: undefined };
      return new URLSearchParams({
        code: "code",
        state: tamper === "state" ? "wrong" : asked.get("state")!,
      }).toString();
    },
  };
}
