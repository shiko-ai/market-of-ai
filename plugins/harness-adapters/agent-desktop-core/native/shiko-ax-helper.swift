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

func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return trimmed
}

func labelOf(_ element: AXUIElement) -> String {
    if let s = nonEmpty(attribute(element, kAXTitleAttribute)) { return s }
    if let s = nonEmpty(attribute(element, kAXDescriptionAttribute)) { return s }
    if let s = nonEmpty(attribute(element, kAXPlaceholderValueAttribute)) { return s }
    if let s = nonEmpty(attribute(element, kAXHelpAttribute)) { return s }
    if attribute(element, kAXRoleAttribute) == kAXStaticTextRole,
       let s = nonEmpty(attribute(element, kAXValueAttribute)) { return s }
    return ""
}

func windowSize(_ window: AXUIElement) -> (Double, Double) {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &raw) == .success,
          let raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return (0, 0) }
    var size = CGSize.zero
    guard AXValueGetValue(raw as! AXValue, .cgSize, &size) else { return (0, 0) }
    return (Double(size.width), Double(size.height))
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return [] }
    return value as? [AXUIElement] ?? []
}

func controls(_ root: AXUIElement, named names: Set<String>, substring: Bool = false) -> [AXUIElement] {
    let loweredNames = substring ? names.map { $0.lowercased() } : []
    var queue: [AXUIElement] = [root]
    var cursor = 0
    var result: [AXUIElement] = []
    while cursor < queue.count && cursor < 3000 {
        let node = queue[cursor]
        cursor += 1
        let label = labelOf(node)
        if !label.isEmpty {
            if substring {
                let lower = label.lowercased()
                if loweredNames.contains(where: { lower.contains($0) }) { result.append(node) }
            } else if names.contains(label) {
                result.append(node)
            }
        }
        if queue.count < 3000 {
            let kids = elements(node, kAXChildrenAttribute)
            if !kids.isEmpty {
                let remaining = 3000 - queue.count
                queue.append(contentsOf: kids.prefix(min(120, remaining)))
            }
        }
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
func wizardControl(_ root: AXUIElement, _ labels: Set<String>, roles: Set<String>, substring: Bool = false) -> AXUIElement? {
    let hits = controls(root, named: labels, substring: substring).filter { roles.contains(attribute($0, kAXRoleAttribute) ?? "") }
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
    for _ in 0..<10 {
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
    let manual = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    guard manual else { exit(2) }
case "snapshot":
    var focused: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused)
    let windows = elements(app, kAXWindowsAttribute)
    let result: [[String: Any]] = windows.enumerated().map { (idx, window) in
        let title = attribute(window, kAXTitleAttribute) ?? ""
        let (w, h) = windowSize(window)
        return [
            "index": idx,
            "id": title,
            "title": title,
            "subrole": attribute(window, kAXSubroleAttribute) ?? "",
            "hasSheet": hasSheet(window),
            "focused": focused.map { CFEqual(window, $0) } ?? false,
            "width": Int(w),
            "height": Int(h),
            "visible": w > 0 && h > 0
        ]
    }
    let output = try JSONSerialization.data(withJSONObject: result)
    FileHandle.standardOutput.write(output)
    exit(0)
case "focus":
    guard let payload = wizardPayload(), let title = payload["title"], !title.isEmpty,
          let running = NSRunningApplication(processIdentifier: pid) else { exit(2) }
    var focusedWin: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focusedWin)
    let all = elements(app, kAXWindowsAttribute).filter {
        attribute($0, kAXTitleAttribute) == title &&
        attribute($0, kAXSubroleAttribute) == kAXStandardWindowSubrole &&
        !hasSheet($0)
    }
    let visible = all.filter { let (w, h) = windowSize($0); return w > 0 && h > 0 }
    let pool = visible.isEmpty ? all : visible
    let candidate: AXUIElement?
    if pool.count == 1 {
        candidate = pool.first
    } else if let f = focusedWin, let hit = pool.first(where: { CFEqual($0, f) }) {
        candidate = hit
    } else {
        candidate = pool.max { a, b in
            let sa = windowSize(a), sb = windowSize(b)
            return (sa.0 * sa.1) < (sb.0 * sb.1)
        }
    }
    guard let targetWindow = candidate,
          running.activate(options: [.activateIgnoringOtherApps]),
          AXUIElementPerformAction(targetWindow, kAXRaiseAction as CFString) == .success else { exit(2) }
    _ = AXUIElementSetAttributeValue(targetWindow, kAXMainAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(app, kAXFocusedWindowAttribute as CFString, targetWindow)
    for _ in 0..<12 {
        if let window = wizardWindow(), CFEqual(window, targetWindow), !hasSheet(window) { print("ready"); exit(0) }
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
    let loginRoles: Set<String> = [kAXButtonRole, kAXStaticTextRole, "AXLink"]
    let signIn = roots.flatMap { controls($0, named: ["sign in", "log in", "请先登录", "立即登录", "登录"], substring: true) }
        .filter { loginRoles.contains(attribute($0, kAXRoleAttribute) ?? "") }
    if !signIn.isEmpty { exit(3) }
case "select-models":
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { exit(2) }
    let roles: Set<String> = [kAXButtonRole, kAXRadioButtonRole, "AXLink", kAXRowRole, "AXTab", kAXStaticTextRole, kAXMenuItemRole]
    let matches = elements(app, kAXWindowsAttribute).flatMap { controls($0, named: ["Models", "模型", "模型管理", "Model Management"]) }
        .filter { roles.contains(attribute($0, kAXRoleAttribute) ?? "") }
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
        for _ in 0..<20 {
            Thread.sleep(forTimeInterval: 0.15)
            guard let active = wizardWindow() else { break }
            if !controls(active, named: ["拒绝回环", "cloud proxy", "云端中转", "loopback is blocked", "loopback denied"], substring: true).isEmpty {
                outcome = "rejected"
                break
            }
            if !controls(active, named: ["401", "http 401", "invalid api key", "unauthorized", "鉴权失败", "密钥无效"], substring: true).isEmpty {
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
    for _ in 0..<20 {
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
