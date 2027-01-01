import { json } from "../../_shared/http.js";

export async function onRequestPost() {
  return json({ error: "تسجيل الدخول متاح عبر حساب GitHub فقط." }, 410);
}
