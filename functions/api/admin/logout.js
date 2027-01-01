import { clearSessionCookie, getSessionUser, isSameOriginMutation } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

export async function onRequestPost({ request, env }) {
  if (!isSameOriginMutation(request)) return json({ error: "Origin check failed." }, 403);
  if (!await getSessionUser(request, env)) return json({ error: "Not signed in." }, 401);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(request), "cache-control": "no-store" });
}
