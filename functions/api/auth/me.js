import { getSessionUser } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

export async function onRequestGet({ request, env }) {
  const user = await getSessionUser(request, env);
  if (!user) return json({ authenticated: false }, 200, { "cache-control": "no-store" });
  const origin = new URL(request.url).origin;
  return json({ authenticated: true, user, base_url: `${origin}/v1` }, 200, { "cache-control": "no-store" });
}
