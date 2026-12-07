import AppKit
import ApplicationServices

func focusedField(_ app: AXUIElement) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .success,
          let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func attribute(_ element: AXUIElement, _ name: String) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? String
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return [] }
    return value as? [AXUIElement] ?? []
}

func controls(_ root: AXUIElement, named names: Set<String>) -> [AXUIElement] {
    var pending = [root], result: [AXUIElement] = []
    for _ in 0..<800 {
        guard let node = pending.popLast() else { break }
        let label = attribute(node, kAXTitleAttribute) ?? attribute(node, kAXDescriptionAttribute) ?? ""
        if names.contains(label) {
            result.append(node)
        }
        pending.append(contentsOf: elements(node, kAXChildrenAttribute).prefix(100))
    }
    return result
}

guard CommandLine.arguments.count == 4, let pid = Int32(CommandLine.arguments[2]), pid > 0,
      AXIsProcessTrusted(),
      NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == CommandLine.arguments[3] else { exit(1) }
let app = AXUIElementCreateApplication(pid)
func activeSecureField() -> AXUIElement? {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let field = focusedField(app), attribute(field, kAXSubroleAttribute) == kAXSecureTextFieldSubrole else { return nil }
    return field
}
func wizardPayload() -> [String: String]? {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard data.count <= 8192 else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: String]
}
func wizardWindow() -> AXUIElement? {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &raw) == .success,
          let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return (raw as! AXUIElement)
}
func wizardControl(_ root: AXUIElement, _ labels: Set<String>, roles: Set<String>) -> AXUIElement? {
    let hits = controls(root, named: labels).filter { roles.contains(attribute($0, kAXRoleAttribute) ?? "") }
    return hits.count == 1 ? hits[0] : nil
}
func wizardFields(_ root: AXUIElement) -> (base: AXUIElement, model: AXUIElement, key: AXUIElement)? {
    let textRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole]
    guard let base = wizardControl(root, ["Base URL", "API Base URL", "接口地址", "基础地址"], roles: textRoles),
          let model = wizardControl(root, ["Model ID", "Model Identifier", "模型 ID", "模型标识"], roles: textRoles),
          let key = wizardControl(root, ["API Key", "API 密钥", "密钥"], roles: textRoles),
          attribute(key, kAXSubroleAttribute) == kAXSecureTextFieldSubrole else { return nil }
    return (base, model, key)
}
func openWizardFields() -> (base: AXUIElement, model: AXUIElement, key: AXUIElement)? {
    guard let window = wizardWindow() else { return nil }
    if let fields = wizardFields(window) { return fields }
    guard let add = wizardControl(window, ["Add Model", "Add Custom Model", "添加自定义模型", "添加模型"], roles: [kAXButtonRole]),
          AXUIElementPerformAction(add, kAXPressAction as CFString) == .success else { return nil }
    for _ in 0..<8 {
        Thread.sleep(forTimeInterval: 0.1)
        if let current = wizardWindow(), let fields = wizardFields(current) { return fields }
    }
    return nil
}
func validMetadata(_ payload: [String: String]?) -> (String, String)? {
    guard let base = payload?["baseUrl"], let model = payload?["model"], !model.isEmpty, model.count <= 512,
          model.rangeOfCharacter(from: .controlCharacters) == nil,
          base.range(of: #"^http://127\.0\.0\.1:[0-9]+/v1$"#, options: .regularExpression) != nil,
          let port = URLComponents(string: base)?.port, (1...65535).contains(port) else { return nil }
    return (base, model)
}
func setWizardValue(_ field: AXUIElement, _ value: String) -> Bool {
    AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, value as CFString) == .success
}
func setMetadata(_ fields: (base: AXUIElement, model: AXUIElement, key: AXUIElement), _ values: (String, String)) -> Bool {
    setWizardValue(fields.base, values.0) && setWizardValue(fields.model, values.1)
        && attribute(fields.base, kAXValueAttribute) == values.0 && attribute(fields.model, kAXValueAttribute) == values.1
}
func hasWizardModel(_ window: AXUIElement, _ model: String) -> Bool {
    wizardControl(window, [model], roles: [kAXRowRole, kAXCellRole, kAXStaticTextRole]) != nil
}
func hasSheet(_ window: AXUIElement) -> Bool {
    elements(window, kAXChildrenAttribute).contains { attribute($0, kAXRoleAttribute) == kAXSheetRole }
}
switch CommandLine.arguments[1] {
case "enable":
    guard AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success else { exit(2) }
case "snapshot":
    var focused: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused)
    let windows = elements(app, kAXWindowsAttribute)
    let result: [[String: Any]] = windows.map { window in
        let title = attribute(window, kAXTitleAttribute) ?? ""
        return [
            "id": title,
            "title": title,
            "subrole": attribute(window, kAXSubroleAttribute) ?? "",
            "hasSheet": hasSheet(window),
            "focused": focused.map { CFEqual(window, $0) } ?? false
        ]
    }
    let output = try JSONSerialization.data(withJSONObject: result)
    FileHandle.standardOutput.write(output)
    exit(0)
case "focus":
    guard let title = wizardPayload()?["title"], !title.isEmpty,
          let running = NSRunningApplication(processIdentifier: pid) else { exit(2) }
    let candidates = elements(app, kAXWindowsAttribute).filter { attribute($0, kAXTitleAttribute) == title }
    guard candidates.count == 1, let candidate = candidates.first,
          attribute(candidate, kAXSubroleAttribute) == kAXStandardWindowSubrole, !hasSheet(candidate),
          running.activate(options: [.activateIgnoringOtherApps]),
          AXUIElementPerformAction(candidate, kAXRaiseAction as CFString) == .success else { exit(2) }
    _ = AXUIElementSetAttributeValue(candidate, kAXMainAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(app, kAXFocusedWindowAttribute as CFString, candidate)
    for _ in 0..<12 {
        if let window = wizardWindow(), CFEqual(window, candidate), !hasSheet(window) { print("ready"); exit(0) }
        Thread.sleep(forTimeInterval: 0.05)
    }
    exit(2)
case "models":
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 43, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 43, keyDown: false) else { exit(2) }
    down.flags = .maskCommand
    up.flags = .maskCommand
    down.postToPid(pid)
    up.postToPid(pid)
case "login":
    let roots = elements(app, kAXWindowsAttribute)
    guard !roots.isEmpty else { exit(2) }
    let signIn = roots.flatMap { controls($0, named: ["Sign in", "Log in", "登录", "请先登录"]) }
    if !signIn.isEmpty { exit(3) }
case "select-models":
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { exit(2) }
    let matches = elements(app, kAXWindowsAttribute).flatMap { controls($0, named: ["Models", "模型"]) }
        .filter { [kAXButtonRole, kAXRadioButtonRole, "AXLink", kAXRowRole].contains(attribute($0, kAXRoleAttribute) ?? "") }
    guard matches.count == 1, AXUIElementPerformAction(matches[0], kAXPressAction as CFString) == .success else { exit(2) }
case "inspect":
    let payload = wizardPayload()
    guard let values = validMetadata(payload), let window = wizardWindow() else { print("unknown"); exit(0) }
    if wizardFields(window) == nil && hasWizardModel(window, values.1) { print("exists"); exit(0) }
    guard let fields = openWizardFields() else { print("unknown"); exit(0) }
    guard let token = payload?["probeToken"] else { print("direct"); exit(0) }
    guard token.range(of: #"^shiko-loopback-probe-[a-f0-9]{24}$"#, options: .regularExpression) != nil,
          setMetadata(fields, values), let current = wizardWindow(),
          let test = wizardControl(current, ["Test Connection", "测试连接", "验证连接"], roles: [kAXButtonRole]),
          setWizardValue(fields.key, token) else { print("unknown"); exit(0) }
    var outcome = "unknown"
    if AXUIElementPerformAction(test, kAXPressAction as CFString) == .success {
        for _ in 0..<16 {
            Thread.sleep(forTimeInterval: 0.15)
            guard let active = wizardWindow() else { break }
            if !controls(active, named: ["拒绝回环", "Cloud Proxy", "云端中转", "Loopback is blocked"]).isEmpty {
                outcome = "rejected"
                break
            }
            if !controls(active, named: ["401", "HTTP 401", "Invalid API Key", "Unauthorized", "鉴权失败", "密钥无效"]).isEmpty {
                outcome = "direct"
                break
            }
        }
    }
    _ = setWizardValue(fields.key, "")
    print(outcome)
    exit(0)
case "submit":
    guard let values = validMetadata(wizardPayload()), let window = wizardWindow(), let fields = wizardFields(window),
          attribute(fields.base, kAXValueAttribute) == values.0, attribute(fields.model, kAXValueAttribute) == values.1,
          let save = wizardControl(window, ["Save", "保存", "Confirm", "确认"], roles: [kAXButtonRole]),
          AXUIElementPerformAction(save, kAXPressAction as CFString) == .success else { exit(2) }
case "readback":
    guard let model = wizardPayload()?["model"], !model.isEmpty else { print("unknown"); exit(0) }
    var outcome = "unknown"
    for _ in 0..<14 {
        guard let window = wizardWindow() else { break }
        if wizardFields(window) == nil {
            if hasWizardModel(window, model) { outcome = "saved"; break }
            if wizardControl(window, ["Add Model", "Add Custom Model", "添加自定义模型", "添加模型"], roles: [kAXButtonRole]) != nil {
                outcome = "absent"
            }
        }
        Thread.sleep(forTimeInterval: 0.15)
    }
    print(outcome)
    exit(0)
case "clear-draft":
    if let values = validMetadata(wizardPayload()), let window = wizardWindow(), let fields = wizardFields(window),
       attribute(fields.base, kAXValueAttribute) == values.0, attribute(fields.model, kAXValueAttribute) == values.1 {
        _ = setWizardValue(fields.key, "")
    }
case "set", "paste":
    let payload = wizardPayload()
    guard let value = payload?["key"], !value.isEmpty, value.utf8.count <= 4096,
          value.utf8.allSatisfy({ $0 >= 0x21 && $0 <= 0x7e }),
          let values = validMetadata(payload), let window = wizardWindow(), let fields = wizardFields(window),
          setMetadata(fields, values),
          AXUIElementSetAttributeValue(fields.key, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { exit(2) }
    func sameKeyField() -> Bool {
        guard let current = wizardWindow(), CFEqual(window, current), let form = wizardFields(current),
              CFEqual(form.key, fields.key), let active = activeSecureField(), CFEqual(form.key, active) else { return false }
        return attribute(form.base, kAXValueAttribute) == values.0 && attribute(form.model, kAXValueAttribute) == values.1
    }
    if CommandLine.arguments[1] == "set" {
        guard sameKeyField(), setWizardValue(fields.key, value) else { exit(2) }
        print("ready")
        exit(0)
    }
    let clipboard = NSPasteboard.general
    let original = (clipboard.pasteboardItems ?? []).map { item in
        item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
    }
    guard sameKeyField(),
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false) else { exit(2) }
    let concealed = NSPasteboardItem()
    concealed.setData(Data(value.utf8), forType: .string)
    concealed.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
    concealed.setData(Data(), forType: .init("org.nspasteboard.TransientType"))
    func restore(_ expected: Int) {
        guard clipboard.changeCount == expected else { return }
        clipboard.clearContents()
        let items = original.map { contents in
            let item = NSPasteboardItem()
            for (type, bytes) in contents { item.setData(bytes, forType: type) }
            return item
        }
        if !items.isEmpty { clipboard.writeObjects(items) }
    }
    clipboard.clearContents()
    guard clipboard.writeObjects([concealed]) else {
        restore(clipboard.changeCount)
        exit(2)
    }
    let change = clipboard.changeCount
    if sameKeyField() {
        down.flags = .maskCommand
        up.flags = .maskCommand
        down.postToPid(pid)
        up.postToPid(pid)
        Thread.sleep(forTimeInterval: 0.32)
    } else {
        restore(change)
        exit(2)
    }
    restore(change)
default: exit(2)
}
print("ready")
