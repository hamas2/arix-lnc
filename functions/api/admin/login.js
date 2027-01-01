import { json } from "../../_shared/http.js";

export async function onRequestPost() {
  return json({ error: "تم استبدال دخول الإدارة بتسجيل الحسابات. استخدم /api/auth/login." }, 410);
}
