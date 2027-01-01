import { json } from "../../_shared/http.js";

export async function onRequestGet() {
  return json({ error: "Use /api/keys." }, 410);
}

export async function onRequestPost() {
  return json({ error: "Use /api/keys." }, 410);
}
