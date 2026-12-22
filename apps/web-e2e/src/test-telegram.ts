/**
 * M73-T5: Telegram's Bot API as the browser stack's api sees it (TELEGRAM_FETCH): nothing leaves the machine. A token
 * with "revoked" in it is refused as Telegram refuses one it doesn't know; any other is the bot @storm_e2e_bot, and
 * every message is taken as sent.
 */
export const TEST_BOT = "storm_e2e_bot";

export const TEST_TELEGRAM_FETCH: typeof fetch = (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const [, token = "", method = ""] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url) ?? [];
  const answer = (status: number, body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  if (!method) return answer(404, { ok: false, description: "Not Found" });
  if (token.includes("revoked")) return answer(401, { ok: false, error_code: 401, description: "Unauthorized" });
  if (method === "getMe") return answer(200, { ok: true, result: { id: 1, is_bot: true, first_name: "Storm", username: TEST_BOT } });
  if (method === "sendMessage") return answer(200, { ok: true, result: { message_id: 1 } });
  return answer(200, { ok: true, result: true });
};
