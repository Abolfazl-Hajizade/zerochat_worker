import fs from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("Usage: node patch-mtgo-wasm.mjs <path-to-bridge.go>");
let source = fs.readFileSync(file, "utf8");

function replaceOnce(needle, replacement, label) {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + needle.length) >= 0) {
    throw new Error(`Expected exactly one occurrence of ${label}`);
  }
  source = source.slice(0, first) + replacement + source.slice(first + needle.length);
}

replaceOnce(
  "import (\n",
  "import (\n\t\"bytes\"\n\t\"strconv\"\n",
  "import block",
);

replaceOnce(
  `\tclient, err := telegram.NewClient(cfg.APIID, cfg.APIHash, &cfg)
\tif err != nil {
\t\treturn jsError(fmt.Errorf("createClient: %w", err))
\t}

\tid := nextClientID.Add(1)`,
  `\tclient, err := telegram.NewClient(cfg.APIID, cfg.APIHash, &cfg)
\tif err != nil {
\t\treturn jsError(fmt.Errorf("createClient: %w", err))
\t}

\t// Expose MTProto push updates to JavaScript.
\tif onUpdate := opts.Get("onUpdate"); onUpdate.Type() == js.TypeFunction {
\t\tclient.OnUpdateReceived(func(_ *telegram.Client, updates tg.UpdatesClass) {
\t\t\tdata, marshalErr := json.Marshal(updates)
\t\t\tif marshalErr != nil {
\t\t\t\treturn
\t\t\t}
\t\t\tfunc() {
\t\t\t\tdefer func() { _ = recover() }()
\t\t\t\tonUpdate.Invoke(jsonToJSValue(data))
\t\t\t}()
\t\t})
\t}

\tid := nextClientID.Add(1)`,
  "createClient update callback insertion point",
);

replaceOnce(
  `\t\t// -- Peer resolution --
\t\t"resolveUsername": js.FuncOf(jsRPC("contacts.resolveUsername", "")),`,
  `\t\t// -- Peer resolution --
\t\t"resolveUsername": js.FuncOf(jsRPC("contacts.resolveUsername", "")),
\t\t"resolvePeer": js.FuncOf(func(this js.Value, args []js.Value) any {
\t\t\tif len(args) < 1 || args[0].Type() != js.TypeString {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("resolvePeer: username string required")))
\t\t\t\t})
\t\t\t}
\t\t\tusername := args[0].String()
\t\t\treturn newPromise(func(resolve, reject js.Value) {
\t\t\t\tsafeGo(reject, func() {
\t\t\t\t\tctx, cancel := context.WithTimeout(context.Background(), timeout)
\t\t\t\t\tdefer cancel()
\t\t\t\t\tpeer, err := client.ResolvePeer(ctx, username)
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(err))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\tdata, err := json.Marshal(peer)
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(err))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\tresolve.Invoke(jsonToJSValue(data))
\t\t\t\t})
\t\t\t})
\t\t}),`,
  "resolvePeer bridge insertion point",
);

replaceOnce(
  `\t\t"resolvePhone":    js.FuncOf(jsRPC("contacts.resolvePhone", "")),`,
  `\t\t"resolvePhone":    js.FuncOf(jsRPC("contacts.resolvePhone", "")),
\t\t"sendMessageToUsername": js.FuncOf(func(this js.Value, args []js.Value) any {
\t\t\tif len(args) < 2 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeString {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("sendMessageToUsername: username and message strings required")))
\t\t\t\t})
\t\t\t}
\t\t\tusername, message := args[0].String(), args[1].String()
\t\t\treturn newPromise(func(resolve, reject js.Value) {
\t\t\t\tsafeGo(reject, func() {
\t\t\t\t\tctx, cancel := context.WithTimeout(context.Background(), timeout)
\t\t\t\t\tdefer cancel()
\t\t\t\t\tpeer, err := client.ResolvePeer(ctx, username)
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("resolve peer: %w", err)))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\treq := &tg.MessagesSendMessageRequest{Peer: peer, Message: message, RandomID: client.RandomID()}
\t\t\t\t\tresult, err := client.Raw().Invoke(ctx, req, func(r *tg.Reader) (tg.TLObject, error) {
\t\t\t\t\t\treturn tg.ReadTLObject(r)
\t\t\t\t\t})
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("messages.sendMessage: %w", err)))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\tpeerJSON, _ := json.Marshal(peer)
\t\t\t\t\tresultJSON, err := json.Marshal(result)
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("marshal send result: %w", err)))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\tpayload, _ := json.Marshal(map[string]any{"peer_type": fmt.Sprintf("%T", peer), "peer": json.RawMessage(peerJSON), "result": json.RawMessage(resultJSON)})
\t\t\t\t\tresolve.Invoke(jsonToJSValue(payload))
\t\t\t\t})
\t\t\t})
\t\t}),
\t\t"sendMessageToUser": js.FuncOf(func(this js.Value, args []js.Value) any {
\t\t\tif len(args) < 3 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeString || args[2].Type() != js.TypeString {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("sendMessageToUser: user id, access hash and message strings required")))
\t\t\t\t})
\t\t\t}
\t\t\tuserID, err1 := strconv.ParseInt(args[0].String(), 10, 64)
\t\t\taccessHash, err2 := strconv.ParseInt(args[1].String(), 10, 64)
\t\t\tmessage := args[2].String()
\t\t\tif err1 != nil || err2 != nil {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("sendMessageToUser: invalid Telegram user identifiers")))
\t\t\t\t})
\t\t\t}
\t\t\treturn newPromise(func(resolve, reject js.Value) {
\t\t\t\tsafeGo(reject, func() {
\t\t\t\t\tctx, cancel := context.WithTimeout(context.Background(), timeout)
\t\t\t\t\tdefer cancel()
\t\t\t\t\tpeer := &tg.InputPeerUser{UserID: userID, AccessHash: accessHash}
\t\t\t\t\treq := &tg.MessagesSendMessageRequest{Peer: peer, Message: message, RandomID: client.RandomID()}
\t\t\t\t\t_, err := client.Raw().Invoke(ctx, req, func(r *tg.Reader) (tg.TLObject, error) {
\t\t\t\t\t\treturn tg.ReadTLObject(r)
\t\t\t\t\t})
\t\t\t\t\tif err != nil {
\t\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("messages.sendMessage: %w", err)))
\t\t\t\t\t\treturn
\t\t\t\t\t}
\t\t\t\t\tresolve.Invoke(js.ValueOf(true))
\t\t\t\t})
\t\t\t})
\t\t}),`,
  "typed send method insertion point",
);

replaceOnce(
  `func jsValueToJSON(v js.Value) []byte {
\ts := js.Global().Get("JSON").Call("stringify", v).String()
\treturn []byte(s)
}

func jsonToJSValue(b []byte) js.Value {
\treturn js.Global().Get("JSON").Call("parse", string(b))
}`,
  `func jsValueToJSON(v js.Value) []byte {
\ts := js.Global().Get("JSON").Call("stringify", v).String()
\tvar value any
\tdecoder := json.NewDecoder(bytes.NewBufferString(s))
\tdecoder.UseNumber()
\tif decoder.Decode(&value) != nil {
\t\treturn []byte(s)
\t}
\tnormalized, err := json.Marshal(normalizeLongJSON(value, false))
\tif err != nil {
\t\treturn []byte(s)
\t}
\treturn normalized
}

func jsonToJSValue(b []byte) js.Value {
\tvar value any
\tdecoder := json.NewDecoder(bytes.NewReader(b))
\tdecoder.UseNumber()
\tif decoder.Decode(&value) == nil {
\t\tif normalized, err := json.Marshal(normalizeLongJSON(value, true)); err == nil {
\t\t\tb = normalized
\t\t}
\t}
\treturn js.Global().Get("JSON").Call("parse", string(b))
}

// Preserve Telegram int64 values across the JavaScript Number boundary.
func normalizeLongJSON(value any, toJS bool) any {
\tswitch v := value.(type) {
\tcase map[string]any:
\t\tfor key, item := range v {
\t\t\tif key == "access_hash" || key == "random_id" || key == "reply_to_msg_id" {
\t\t\t\tif toJS {
\t\t\t\t\tif n, ok := item.(json.Number); ok {
\t\t\t\t\t\tv[key] = n.String()
\t\t\t\t\t\tcontinue
\t\t\t\t\t}
\t\t\t\t} else if s, ok := item.(string); ok {
\t\t\t\t\tif _, err := strconv.ParseInt(s, 10, 64); err == nil {
\t\t\t\t\t\tv[key] = json.Number(s)
\t\t\t\t\t\tcontinue
\t\t\t\t\t}
\t\t\t\t}
\t\t\t}
\t\t\tv[key] = normalizeLongJSON(item, toJS)
\t\t}
\tcase []any:
\t\tfor i, item := range v {
\t\t\tv[i] = normalizeLongJSON(item, toJS)
\t\t}
\t}
\treturn value
}`,
  "JSON bridge helper functions",
);

fs.writeFileSync(file, source);
