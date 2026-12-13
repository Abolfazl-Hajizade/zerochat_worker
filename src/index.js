import { TelegramUserbotDO, loadMtgoRuntime } from "./production-telegram-userbot.js";

export { TelegramUserbotDO };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const stub = env.TELEGRAM_USERBOT.getByName("personal-account-base");
      const status = await stub.fetch("https://userbot/status");
      const data = await status.json();
      return Response.json({ ok: true, service: "qubo-telegram-userbot-experiment", userbot: { connected: !!data.connected, phase: data.phase || "idle", privateMessagesEnabled: !!data.privateMessagesEnabled } });
    }
    if (url.pathname === "/admin/reset-legacy" && request.method === "POST") {
      if (!env.ADMIN_SECRET || request.headers.get("authorization") !== "Bearer " + env.ADMIN_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const names = ["personal-account", "personal-account-v2", "personal-account-v3"];
      const results = [];
      for (const name of names) {
        try {
          const stub = env.TELEGRAM_USERBOT.getByName(name);
          const response = await stub.fetch(new Request("https://userbot/reset", {
            method: "POST",
            headers: { authorization: "Bearer " + env.ADMIN_SECRET },
          }));
          results.push({ name, ok: response.ok, status: response.status });
        } catch (error) {
          results.push({ name, ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }
      return Response.json({ ok: results.every((item) => item.ok), results });
    }
    if (url.pathname === "/wasm-probe") {
      try {
        const mtgo = await loadMtgoRuntime();
        return Response.json({ ok: true, wasmInstantiated: true, createClientAvailable: typeof mtgo.createClient === "function", telegramConnected: false });
      } catch (error) {
        return Response.json({ ok: false, wasmInstantiated: false, error: error.message }, { status: 503 });
      }
    }
    if (url.pathname === "/userbot/start" || url.pathname === "/userbot/status" || url.pathname === "/userbot/send-test") {
      const stub = env.TELEGRAM_USERBOT.getByName("personal-account-base");
      const targetPath = url.pathname === "/userbot/start" ? "/start" : url.pathname === "/userbot/status" ? "/status" : "/send-test";
      const target = new URL(targetPath, url);
      return stub.fetch(new Request(target, { method: request.method, headers: request.headers }));
    }
    return Response.json({ ok: false, error: "Unknown endpoint." }, { status: 404 });
  },
};
