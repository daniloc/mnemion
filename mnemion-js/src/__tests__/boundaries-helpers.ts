// Router fixtures for boundaries.test.ts: the real /api handlers behind the real
// router, reached once as an OAuth bearer (a native app or any signed-in client)
// and once as a person's browser cookie.
import { env } from "cloudflare:test";
import { createRouter, createSessionCookie, Method, Auth, type Env } from "../../shared/Routing/router";
import { mutateEntry, batchMutate, evolveSchema } from "../../shared/Routing/routes/pages";
import { HIVE_ID } from "../../shared/core/constants";

const SECRET = "test-master-secret";

export async function pagesRouteHandlers() {
  const dispatch = createRouter([
    { method: Method.POST, pattern: "/api/mutate/:pattern", auth: Auth.SESSION, handler: mutateEntry },
    { method: Method.POST, pattern: "/api/batch", auth: Auth.SESSION, handler: batchMutate },
    { method: Method.POST, pattern: "/api/evolve", auth: Auth.SESSION, handler: evolveSchema },
  ]);
  const grant = { audience: "https://hive.test/", grant: { props: { hiveId: HIVE_ID, actor: "owner", issuedAt: Math.floor(Date.now() / 1000) } } };
  const testEnv = {
    ...env,
    MNEMION_SECRET: SECRET,
    OAUTH_PROVIDER: { unwrapToken: async (t: string) => (t === "app" ? grant : null) },
  } as unknown as Env;
  const cookie = (await createSessionCookie(SECRET, "hive.test", env.OAUTH_KV, "owner")).split(";")[0];
  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    dispatch(new Request(`https://hive.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }), testEnv);
  return {
    bearerCall: (path: string, body: unknown) => post(path, body, { Authorization: "Bearer app" }),
    cookieCall: (path: string, body: unknown) => post(path, body, { Cookie: cookie, Origin: "https://hive.test" }),
  };
}
