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
  "import (\n\t\"bytes\"\n\t\"reflect\"\n\t\"strconv\"\n\t\"strings\"\n",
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
\t\t\tdata, marshalErr := marshalTLUpdateJSON(updates)
\t\t\tif marshalErr != nil {
\t\t\t\treturn
\t\t\t}
\t\t\tdiagnostic, diagnosticErr := json.Marshal(updateDiagnostics(updates))
\t\t\tif diagnosticErr != nil {
\t\t\t\tdiagnostic = []byte("{}")
\t\t\t}
\t\t\tfunc() {
\t\t\t\tdefer func() { _ = recover() }()
\t\t\t\tonUpdate.Invoke(jsonToJSValue(data), jsonToJSValue(diagnostic))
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
\t\t}),
\t\t"resolvePeerById": js.FuncOf(func(this js.Value, args []js.Value) any {
\t\t\tif len(args) < 1 || args[0].Type() != js.TypeString {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("resolvePeerById: numeric user id string required")))
\t\t\t\t})
\t\t\t}
\t\t\tuserID, err := strconv.ParseInt(args[0].String(), 10, 64)
\t\t\tif err != nil || userID <= 0 {
\t\t\t\treturn newPromise(func(_, reject js.Value) {
\t\t\t\t\treject.Invoke(jsError(fmt.Errorf("resolvePeerById: invalid Telegram user id")))
\t\t\t\t})
\t\t\t}
\t\t\treturn newPromise(func(resolve, reject js.Value) {
\t\t\t\tsafeGo(reject, func() {
\t\t\t\t\tctx, cancel := context.WithTimeout(context.Background(), timeout)
\t\t\t\t\tdefer cancel()
\t\t\t\t\t// Numeric resolution uses MTGo's peer cache, persistence, and Telegram-side fallbacks.
\t\t\t\t\tpeer, err := client.ResolvePeer(ctx, userID)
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
\t\t"setTyping": js.FuncOf(func(this js.Value, args []js.Value) any {
\t\t\tif len(args) < 2 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeString {
\t\t\t\treturn newPromise(func(_, reject js.Value) { reject.Invoke(jsError(fmt.Errorf("setTyping: user id and access hash strings required"))) })
\t\t\t}
\t\t\tuserID, err1 := strconv.ParseInt(args[0].String(), 10, 64)
\t\t\taccessHash, err2 := strconv.ParseInt(args[1].String(), 10, 64)
\t\t\tif err1 != nil || err2 != nil { return newPromise(func(_, reject js.Value) { reject.Invoke(jsError(fmt.Errorf("setTyping: invalid Telegram user identifiers"))) }) }
\t\t\treturn newPromise(func(resolve, reject js.Value) {
\t\t\t\tsafeGo(reject, func() {
\t\t\t\t\tctx, cancel := context.WithTimeout(context.Background(), timeout)
\t\t\t\t\tdefer cancel()
\t\t\t\t\treq := &tg.MessagesSetTypingRequest{Peer: &tg.InputPeerUser{UserID: userID, AccessHash: accessHash}, Action: &tg.SendMessageTypingAction{}}
\t\t\t\t\t_, err := client.Raw().Invoke(ctx, req, func(r *tg.Reader) (tg.TLObject, error) { return tg.ReadTLObject(r) })
\t\t\t\t\tif err != nil { reject.Invoke(jsError(fmt.Errorf("messages.setTyping: %w", err))); return }
\t\t\t\t\tresolve.Invoke(js.ValueOf(true))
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
  `// marshalTLUpdateJSON preserves the concrete Telegram TL constructor names.
func updateDiagnostics(updates tg.UpdatesClass) map[string]any {
	updateTypes := make([]string, 0)
	messageTypes := make([]string, 0)
	peerTypes := make([]string, 0)
	outFlags := make([]bool, 0)
	textLengths := make([]int, 0)
	mediaTypes := make([]string, 0)
	addMessage := func(message tg.MessageClass) {
		if message == nil { return }
		messageTypes = append(messageTypes, fmt.Sprintf("%T", message))
		concrete, ok := message.(*tg.Message)
		if !ok {
			peerTypes = append(peerTypes, "unknown")
			outFlags = append(outFlags, false)
			textLengths = append(textLengths, -1)
			mediaTypes = append(mediaTypes, "unknown")
			return
		}
		if concrete.PeerID == nil { peerTypes = append(peerTypes, "unknown") } else { peerTypes = append(peerTypes, fmt.Sprintf("%T", concrete.PeerID)) }
		outFlags = append(outFlags, concrete.Out)
		textLengths = append(textLengths, len([]rune(concrete.Message)))
		if concrete.Media == nil { mediaTypes = append(mediaTypes, "none") } else { mediaTypes = append(mediaTypes, fmt.Sprintf("%T", concrete.Media)) }
	}
	addUpdate := func(item tg.UpdateClass) {
		if item == nil { return }
		updateTypes = append(updateTypes, fmt.Sprintf("%T", item))
		switch v := item.(type) {
		case *tg.UpdateNewMessage: addMessage(v.Message)
		case *tg.UpdateNewChannelMessage: addMessage(v.Message)
		case *tg.UpdateEditMessage: addMessage(v.Message)
		case *tg.UpdateEditChannelMessage: addMessage(v.Message)
		}
	}
	switch v := updates.(type) {
	case *tg.Updates:
		for _, item := range v.Updates { addUpdate(item) }
	case *tg.UpdatesCombined:
		for _, item := range v.Updates { addUpdate(item) }
	case *tg.UpdateShort:
		addUpdate(v.Update)
	case *tg.UpdateShortMessage:
		messageTypes = append(messageTypes, fmt.Sprintf("%T", v))
		peerTypes = append(peerTypes, "*tg.PeerUser")
		outFlags = append(outFlags, v.Out)
	case *tg.UpdateShortChatMessage:
		messageTypes = append(messageTypes, fmt.Sprintf("%T", v))
		peerTypes = append(peerTypes, "*tg.PeerChat")
		outFlags = append(outFlags, v.Out)
	}
	return map[string]any{
		"goType": fmt.Sprintf("%T", updates),
		"constructorId": fmt.Sprintf("0x%08x", updates.ConstructorID()),
		"updatesCount": len(updateTypes),
		"nestedUpdateTypes": updateTypes,
		"messageTypes": messageTypes,
		"messagePeerTypes": peerTypes,
		"messageOutFlags": outFlags,
		"messageTextLengths": textLengths,
		"messageMediaTypes": mediaTypes,
	}
}
func marshalTLUpdateJSON(value any) ([]byte, error) {
\tdata, err := json.Marshal(value)
\tif err != nil { return nil, err }
\tvar payload any
\tif err := json.Unmarshal(data, &payload); err != nil { return nil, err }
\tenrichTLJSON(payload, reflect.ValueOf(value))
\treturn json.Marshal(payload)
}

var tlObjectType = reflect.TypeOf((*tg.TLObject)(nil)).Elem()

func enrichTLJSON(payload any, source reflect.Value) {
\tfor source.IsValid() && (source.Kind() == reflect.Interface || source.Kind() == reflect.Pointer) {
\t\tif source.IsNil() { return }
\t\tsource = source.Elem()
\t}
\tif !source.IsValid() { return }
\tswitch source.Kind() {
\tcase reflect.Struct:
\t\tobject, ok := payload.(map[string]any)
\t\tif !ok { return }
\t\tif source.CanAddr() && source.Addr().Type().Implements(tlObjectType) {
\t\t\tname := source.Type().Name()
\t\t\tif name != "" {
\t\t\t\tkey := strings.ToLower(name[:1]) + name[1:]
\t\t\t\tif _, exists := object["_"]; !exists { object["_"] = key }
\t\t\t}
\t\t}
\t\ttyp := source.Type()
\t\tfor i := 0; i < source.NumField(); i++ {
\t\t\tfield := typ.Field(i)
\t\t\tif field.PkgPath != "" { continue }
\t\t\ttag := field.Tag.Get("json")
\t\t\tif tag == "-" { continue }
\t\t\tname := strings.Split(tag, ",")[0]
\t\t\tif name == "" { name = field.Name }
\t\t\tif child, exists := object[name]; exists { enrichTLJSON(child, source.Field(i)) }
\t\t}
\tcase reflect.Slice, reflect.Array:
\t\titems, ok := payload.([]any)
\t\tif !ok { return }
\t\tfor i := 0; i < source.Len() && i < len(items); i++ { enrichTLJSON(items[i], source.Index(i)) }
\tcase reflect.Map:
\t\titems, ok := payload.(map[string]any)
\t\tif !ok { return }
\t\titer := source.MapRange()
\t\tfor iter.Next() {
\t\t\tkey := fmt.Sprint(iter.Key().Interface())
\t\t\tif child, exists := items[key]; exists { enrichTLJSON(child, iter.Value()) }
\t\t}
\t}
}

func jsValueToJSON(v js.Value) []byte {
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
