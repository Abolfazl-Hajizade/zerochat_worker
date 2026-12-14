import { TelegramUserbotDO, loadMtgoRuntime } from "./production-telegram-userbot.js";

export { TelegramUserbotDO };

export default {
  async scheduled(controller, env, ctx) {
    const stub = env.TELEGRAM_USERBOT.getByName("personal-account-base");
    ctx.waitUntil(stub.fetch(new Request("https://userbot/ensure", {
      method: "POST",
      headers: { authorization: "Bearer " + env.ADMIN_SECRET },
    })).then(async (response) => {
      if (!response.ok) console.error("Scheduled Telegram reconnect check failed:", response.status);
    }).catch((error) => {
      console.error("Scheduled Telegram reconnect check failed:", String(error?.message || error).slice(0, 200));
    }));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const stub = env.TELEGRAM_USERBOT.getByName("personal-account-base");
      const migration = await stub.fetch(new Request("https://userbot/migrate-legacy", {
        method: "POST",
        headers: { authorization: "Bearer " + env.ADMIN_SECRET },
      }));
      if (!migration.ok) {
        return Response.json({ ok: false, error: "legacy_migration_failed" }, { status: 503 });
      }
      const migrationResult = await migration.json();
      const status = await stub.fetch("https://userbot/status");
      const data = await status.json();
      return Response.json({ ok: true, service: "qubo-telegram-userbot-experiment", migration: migrationResult, userbot: { connected: !!data.connected, phase: data.phase || "idle", privateMessagesEnabled: !!data.privateMessagesEnabled } });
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
