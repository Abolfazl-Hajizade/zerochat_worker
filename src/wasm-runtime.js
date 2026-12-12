import "@mtgo-labs/wasm/wasm_exec.js";

let runtimePromise;

/**
 * Instantiate the patched MTProto Go/WASM runtime from the Worker assets
 * binding. The Go program intentionally remains alive after Register().
 */
export function loadMtgoRuntime(assets) {
  if (!assets || typeof assets.fetch !== "function") {
    throw new Error("Worker ASSETS binding is missing; build the patched WASM asset first.");
  }
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const response = await assets.fetch(
        new Request("https://worker-assets/mtgo-wasm.wasm.gz"),
      );
      if (!response.ok) {
        throw new Error(`WASM asset request failed: HTTP ${response.status}`);
      }
      if (typeof DecompressionStream !== "function") {
        throw new Error("DecompressionStream(gzip) is unavailable in this Worker runtime.");
      }
      const decompressed = response.body.pipeThrough(new DecompressionStream("gzip"));
      const bytes = await new Response(decompressed).arrayBuffer();
      if (typeof globalThis.Go !== "function") {
        throw new Error("Go WASM bootstrap did not register globalThis.Go.");
      }

      const go = new globalThis.Go();
      const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
      // go.run() resolves only when the Go program exits; main intentionally
      // blocks forever, so start it without awaiting the returned promise.
      void go.run(instance).catch((error) => {
        runtimePromise = undefined;
        console.error("MTProto WASM runtime stopped:", error);
      });

      // Register() runs synchronously during Go startup.
      for (let attempt = 0; attempt < 10 && !globalThis.MTGoWasm; attempt += 1) {
        await Promise.resolve();
      }
      if (!globalThis.MTGoWasm || typeof globalThis.MTGoWasm.createClient !== "function") {
        throw new Error("Go WASM started but did not expose MTGoWasm.createClient.");
      }
      return globalThis.MTGoWasm;
    })().catch((error) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}
