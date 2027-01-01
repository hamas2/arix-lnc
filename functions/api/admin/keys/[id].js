import { json } from "../../../_shared/http.js";

export async function onRequestDelete() {
  return json({ error: "Use /api/keys/:id." }, 410);
}
