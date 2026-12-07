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
func readCredential() -> Data? {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    return !data.isEmpty && data.count <= 4096 && data.allSatisfy({ $0 >= 0x21 && $0 <= 0x7e }) ? data : nil
}
switch CommandLine.arguments[1] {
case "enable":
    guard AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success else { exit(2) }
case "snapshot":
    var focused: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused)
    let windows = elements(app, kAXWindowsAttribute)
    let result: [[String: Any]] = windows.enumerated().map { (index, window) in
        let title = attribute(window, kAXTitleAttribute) ?? ""
        let children = elements(window, kAXChildrenAttribute)
        let hasSheet = children.contains { attribute($0, kAXRoleAttribute) == kAXSheetRole }
        return [
            "id": String(index) + ":" + title,
            "title": title,
            "subrole": attribute(window, kAXSubroleAttribute) ?? "",
            "hasSheet": hasSheet,
            "focused": focused.map { CFEqual(window, $0) } ?? false
        ]
    }
    let output = try JSONSerialization.data(withJSONObject: result)
    FileHandle.standardOutput.write(output)
    exit(0)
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
case "set":
    guard let field = activeSecureField(), let data = readCredential(),
          let value = String(data: data, encoding: .ascii), let active = activeSecureField(), CFEqual(field, active),
          AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, value as CFString) == .success else { exit(2) }
case "paste":
    guard let field = activeSecureField() else { exit(2) }
    let clipboard = NSPasteboard.general
    let original = (clipboard.pasteboardItems ?? []).map { item in
        item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
    }
    guard let data = readCredential(), let active = activeSecureField(), CFEqual(field, active),
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false) else { exit(2) }
    let concealed = NSPasteboardItem()
    concealed.setData(data, forType: .string)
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
    if let active = activeSecureField(), CFEqual(field, active) {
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
