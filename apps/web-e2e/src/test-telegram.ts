import { pdfWithText } from "./test-pdf";
import { testDay } from "@realentity/storm-testing";

/**
 * M73-T5: Telegram's Bot API as the browser stack's api and worker see it (their TELEGRAM_FETCH): nothing leaves the
 * machine. A token with "revoked" in it is refused as Telegram refuses one it doesn't know; any other is the bot
 * @storm_e2e_bot (M80: one with "appbot" in it @app<its number>_e2e_bot), and every message is taken as sent. M73-T6:
 * the files a test sends the bot (TELEGRAM_FILES, by their file_id) are there to download.
 */
export const TEST_BOT = "storm_e2e_bot";

/** A 1×1 PNG: a photo sent to the bot. */
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const date = testDay;

/** M73-T6: the files the tests send the bot, by their file_id. */
export const TELEGRAM_FILES: Record<string, () => Buffer> = {
  "memo-photo": () => PHOTO,
  // M85-T2: Spending: a café's receipt, its amount read from it.
  "spending-receipt": () => pdfWithText("merchant: Corner Cafe; amount: 23.40; currency: EUR"),
  // Papers: a gym's contract, ending in 40 days with a month's notice.
  "gym-contract": () =>
    pdfWithText(
      `kind: contract; merchant: Gym Club; amount: 39.00; currency: EUR; date: ${date(-325)}; category: personal; ends_on: ${date(40)}; notice_days: 30`,
    ),
};

export const TEST_TELEGRAM_FETCH: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const [, token = "", method = ""] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url) ?? [];
  const answer = (status: number, body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const file = /^https:\/\/api\.telegram\.org\/file\/bot[^/]+\/files\/([\w-]+)$/.exec(url)?.[1];
  if (file) {
    const content = TELEGRAM_FILES[file]?.();
    return Promise.resolve(content ? new Response(new Uint8Array(content), { status: 200 }) : new Response("Not Found", { status: 404 }));
  }
  if (!method) return answer(404, { ok: false, description: "Not Found" });
  if (token.includes("revoked")) return answer(401, { ok: false, error_code: 401, description: "Unauthorized" });
  // M80: a token with "appbot" in it is another bot of its own, named by the number before its colon.
  const username = token.includes("appbot") ? `app${token.split(":")[0]}_e2e_bot` : TEST_BOT;
  if (method === "getMe") return answer(200, { ok: true, result: { id: 1, is_bot: true, first_name: "Storm", username } });
  if (method === "sendMessage") return answer(200, { ok: true, result: { message_id: 1 } });
  if (method === "getFile") {
    const fileId = String((JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { file_id?: string }).file_id);
    const content = TELEGRAM_FILES[fileId]?.();
    if (!content) return answer(400, { ok: false, error_code: 400, description: "Bad Request: invalid file_id" });
    return answer(200, { ok: true, result: { file_id: fileId, file_size: content.length, file_path: `files/${fileId}` } });
  }
  return answer(200, { ok: true, result: true });
};
