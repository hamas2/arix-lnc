import { clearSessionCookie, isSameOriginMutation } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

export async function onRequestPost({ request }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(request), "cache-control": "no-store" });
}
