import { clearSessionCookie, isSameOriginMutation } from "../../_shared/auth.js";
import { json } from "../../_shared/http.js";

export async function onRequestPost({ request }) {
  if (!isSameOriginMutation(request)) return json({ error: "تحقق المصدر فشل." }, 403);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  headers.append("set-cookie", clearSessionCookie(request));
  headers.append("set-cookie", `arix_new_key=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  headers.append("set-cookie", `arix_auth_status=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  headers.append("set-cookie", `arix_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}
