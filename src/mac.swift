// Ryosanki's hands on macOS apps: reads and drives an app's UI through the accessibility API and takes window
// screenshots. mac.ts builds it into ~/.ryosanki/bin/ryosanki-mac. Every command prints one JSON object; errors print
// {"error": …} and exit 1. Never asks for a permission: `check` only reads whether they're granted.
// Elements are found by id (w0.3.1: window 0, child 3, child 1; m0 is an open menu, s the menu bar extra) or by
// title, description, value or identifier. press, right-click, menu and wait first wait until the element exists and
// its frame holds still for 100 ms: a popup that's still animating in moves under the click otherwise.
import AppKit
import ApplicationServices
import ScreenCaptureKit
import UniformTypeIdentifiers

func json(_ o: Any) -> String {
  String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes]), encoding: .utf8)!
}
func out(_ o: Any) -> Never { print(json(o)); exit(0) }
func fail(_ m: String) -> Never { print(json(["error": m])); exit(1) }

var args = Array(CommandLine.arguments.dropFirst())
func flag(_ name: String) -> String? {
  guard let i = args.firstIndex(of: "--\(name)"), i + 1 < args.count else { return nil }
  defer { args.removeSubrange(i...i + 1) }
  return args[i + 1]
}
func arg(_ i: Int, _ what: String) -> String {
  guard i < args.count else { fail("missing \(what)") }
  return args[i]
}

// MARK: Apps and elements

func findApp(_ q: String) -> NSRunningApplication {
  let all = NSWorkspace.shared.runningApplications
  if let pid = pid_t(q), let a = NSRunningApplication(processIdentifier: pid) { return a }
  let l = q.lowercased()
  guard let a = all.first(where: { $0.bundleIdentifier?.lowercased() == l }) ?? all.first(where: { $0.localizedName?.lowercased() == l })
    ?? all.first(where: { $0.activationPolicy != .prohibited && $0.localizedName?.lowercased().hasPrefix(l) == true }) else { fail("no running app matches \"\(q)\"") }
  return a
}

func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func element(_ v: AnyObject?) -> AXUIElement? {
  guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
@_silgen_name("_AXUIElementGetWindow") func _AXUIElementGetWindow(_ e: AXUIElement, _ id: inout CGWindowID) -> AXError
func children(_ e: AXUIElement) -> [AXUIElement] { attr(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func role(_ e: AXUIElement) -> String { attr(e, kAXRoleAttribute) as? String ?? "" }
func frame(_ e: AXUIElement) -> CGRect? {
  var p = CGPoint.zero, s = CGSize.zero
  guard let pv = attr(e, kAXPositionAttribute), let sv = attr(e, kAXSizeAttribute),
        AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
  return CGRect(origin: p, size: s)
}
func rect(_ r: CGRect) -> [Int] { [Int(r.minX), Int(r.minY), Int(r.width), Int(r.height)] }
func cut(_ s: String?, _ n: Int = 120) -> String? {
  guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
  return s.count > n ? String(s.prefix(n)) + "…" : s
}

struct Node {
  let el: AXUIElement, id: String, role: String, title: String?, desc: String?, value: String?, ident: String?, enabled: Bool, frame: CGRect?
  var texts: [String] { [title, desc, value, ident].compactMap { $0 } }
  var dict: [String: Any] {
    var d: [String: Any] = ["id": id, "role": role]
    d["title"] = cut(title); d["desc"] = cut(desc); d["value"] = cut(value); d["ident"] = ident
    if !enabled { d["enabled"] = false }
    if let frame { d["frame"] = rect(frame) }
    return d
  }
}
let keys = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXIdentifierAttribute, kAXEnabledAttribute] as CFArray
func node(_ e: AXUIElement, _ id: String) -> Node {
  var vs: CFArray?
  AXUIElementCopyMultipleAttributeValues(e, keys, [], &vs) // one round trip instead of six
  let v = vs as? [AnyObject] ?? []
  func s(_ i: Int) -> String? {
    guard i < v.count else { return nil }
    if let n = v[i] as? NSNumber, CFGetTypeID(n) != AXValueGetTypeID() { return n.stringValue }
    return v[i] as? String
  }
  let ident = s(4).flatMap { $0.isEmpty || $0.hasPrefix("_NS:") ? nil : $0 } // AppKit's generated ids say nothing
  let r = (s(0) ?? "").replacingOccurrences(of: "AX", with: "", options: .anchored)
  return Node(el: e, id: id, role: r, title: s(1), desc: s(2), value: s(3), ident: ident, enabled: (v.count > 5 ? v[5] as? Bool : nil) ?? true, frame: frame(e))
}

// The app's windows, its open menus (context menus) and its menu bar extra. The menu bar itself is left out: `menubar`.
func roots(_ app: AXUIElement) -> [(String, AXUIElement)] {
  var r = (attr(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).enumerated().map { ("w\($0.offset)", $0.element) }
  r += children(app).filter { role($0) == kAXMenuRole }.enumerated().map { ("m\($0.offset)", $0.element) }
  if let s = element(attr(app, "AXExtrasMenuBar")) { r.append(("s", s)) }
  return r
}
let noise: Set = ["Group", "Unknown", "ScrollArea", "SplitGroup", "LayoutArea", "LayoutItem"]
let skipped: Set = ["ScrollBar", "ValueIndicator", "Splitter"] // with what's inside
func walk(_ app: AXUIElement, depth: Int = 40, _ visit: (Node) -> Void) {
  func go(_ e: AXUIElement, _ id: String, _ d: Int) {
    let n = node(e, id)
    if skipped.contains(n.role) { return }
    if !(noise.contains(n.role) && n.texts.isEmpty) { visit(n) }
    if d < depth { for (i, c) in children(e).enumerated() { go(c, "\(id).\(i)", d + 1) } }
  }
  for (id, e) in roots(app) { go(e, id, 0) }
}

let actionable: Set = ["Button", "MenuItem", "MenuBarItem", "CheckBox", "RadioButton", "PopUpButton", "MenuButton", "Row", "Cell", "Link", "TextField", "Tab"]
func find(_ app: AXUIElement, _ q: String) -> Node? {
  if q.range(of: #"^(w\d+|m\d+|s)(\.\d+)*$"#, options: .regularExpression) != nil {
    let parts = q.split(separator: ".")
    guard var e = roots(app).first(where: { $0.0 == parts[0] })?.1 else { return nil }
    for p in parts.dropFirst() {
      let c = children(e), i = Int(p)!
      guard i < c.count else { return nil }
      e = c[i]
    }
    return node(e, q)
  }
  var exact: [Node] = [], loose: [Node] = []
  let l = q.lowercased()
  walk(app) { n in
    if n.texts.contains(q) { exact.append(n) } else if n.texts.contains(where: { $0.lowercased() == l }) { loose.append(n) }
  }
  let hits = exact.isEmpty ? loose : exact
  return hits.first { actionable.contains($0.role) } ?? hits.first
}

// Until the element exists and holds still: same frame on two looks 100 ms apart.
func wait(_ app: AXUIElement, _ q: String, _ timeout: Double = 5) -> (Node, Int) {
  let t0 = Date()
  while true {
    if let n = find(app, q) {
      Thread.sleep(forTimeInterval: 0.1)
      if frame(n.el) == n.frame { return (node(n.el, n.id), Int(Date().timeIntervalSince(t0) * 1000)) }
    } else { Thread.sleep(forTimeInterval: 0.1) }
    if Date().timeIntervalSince(t0) > timeout { fail("no \"\(q)\" after \(timeout) s") }
  }
}

// MARK: Input

func front(_ a: NSRunningApplication) {
  a.activate()
  for _ in 0..<20 where NSWorkspace.shared.frontmostApplication?.processIdentifier != a.processIdentifier { Thread.sleep(forTimeInterval: 0.05) }
}
func click(_ n: Node, right: Bool = false) {
  guard let f = n.frame else { fail("\(n.id) has no position") }
  let at = CGPoint(x: f.midX, y: f.midY)
  let types: [CGEventType] = right ? [.mouseMoved, .rightMouseDown, .rightMouseUp] : [.mouseMoved, .leftMouseDown, .leftMouseUp]
  for t in types {
    CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: at, mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.03)
  }
}
// Keys go to the app's process, never to whatever happens to be in front.
func post(_ a: NSRunningApplication, _ code: CGKeyCode, _ flags: CGEventFlags = [], text: String? = nil) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
    e.flags = flags
    if let text { let u = Array(text.utf16); e.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u) }
    e.postToPid(a.processIdentifier)
    Thread.sleep(forTimeInterval: 0.01)
  }
}
let codes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
  ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
  "enter": 76, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
  "left": 123, "right": 124, "down": 125, "up": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98,
  "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]
let mods: [String: CGEventFlags] = ["cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate,
  "opt": .maskAlternate, "option": .maskAlternate, "ctrl": .maskControl, "control": .maskControl, "fn": .maskSecondaryFn]

// The context menu that opened, once it holds still (or nil after 2 s). AppKit puts it next to the windows,
// SwiftUI inside the window, under the element.
func openMenu(_ app: AXUIElement) -> Node? {
  let t0 = Date()
  while Date().timeIntervalSince(t0) < 2 {
    var m: Node?
    walk(app) { n in if m == nil && n.role == "Menu" { m = n } }
    if let m {
      Thread.sleep(forTimeInterval: 0.1)
      if frame(m.el) == m.frame { return m }
    } else { Thread.sleep(forTimeInterval: 0.05) }
  }
  return nil
}
func items(_ m: Node) -> [Node] {
  children(m.el).enumerated().map { node($0.element, "\(m.id).\($0.offset)") }.filter { $0.title?.isEmpty == false }
}

// MARK: Commands

let cmd = args.first ?? ""
let commands = ["check", "apps", "tree", "wait", "press", "right-click", "menu", "type", "key", "menubar", "click-status", "screenshot"]
if !commands.contains(cmd) { fail("unknown command \"\(cmd)\": \(commands.joined(separator: ", "))") }
if cmd == "check" {
  out(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
}
if cmd == "apps" {
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1) // a hung app doesn't hold up the list
  let trusted = AXIsProcessTrusted()
  var list: [[String: Any]] = []
  for a in NSWorkspace.shared.runningApplications where a.activationPolicy != .prohibited {
    let ax = AXUIElementCreateApplication(a.processIdentifier)
    let status = trusted && attr(ax, "AXExtrasMenuBar") != nil
    if a.activationPolicy == .accessory && !status { continue } // background helpers; menu bar apps stay
    var d: [String: Any] = ["pid": a.processIdentifier, "name": a.localizedName ?? "", "bundle": a.bundleIdentifier ?? ""]
    if status { d["status"] = true }
    d["windows"] = (trusted ? attr(ax, kAXWindowsAttribute) as? [AXUIElement] ?? [] : []).map { w -> [String: Any] in
      var id: CGWindowID = 0
      _ = _AXUIElementGetWindow(w, &id)
      return ["id": id, "title": attr(w, kAXTitleAttribute) as? String ?? "", "frame": frame(w).map(rect) ?? []]
    }
    list.append(d)
  }
  out(["apps": list])
}

let timeout = flag("timeout").flatMap(Double.init) ?? 5
let depth = flag("depth").flatMap(Int.init) ?? 40
let window = flag("window")
let outFile = flag("out")
let target = findApp(arg(1, "app"))
let app = AXUIElementCreateApplication(target.processIdentifier)

if cmd == "screenshot" {
  guard CGPreflightScreenCaptureAccess() else { fail("Screen Recording isn't granted to the app running Ryosanki (System Settings > Privacy & Security > Screen & System Audio Recording)") }
  guard let outFile else { fail("missing --out <file.png>") }
  _ = NSApplication.shared // ScreenCaptureKit needs the window server connection set up
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  let wins = content.windows.filter { $0.owningApplication?.processID == target.processIdentifier && $0.frame.width > 1 && $0.frame.height > 1 }
  // The named window, or else the largest: the main window, or a menu bar app's popup rather than its icon.
  let pick = window.map { t in wins.first { $0.title?.localizedCaseInsensitiveContains(t) == true } }
    ?? wins.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
  guard let w = pick else { fail(window.map { "no on-screen window titled \"\($0)\"" } ?? "\(target.localizedName ?? "the app") has no window on screen") }
  let filter = SCContentFilter(desktopIndependentWindow: w)
  let cfg = SCStreamConfiguration()
  let scale = min(Double(filter.pointPixelScale), 1568 / max(w.frame.width, w.frame.height))
  cfg.width = Int(w.frame.width * scale); cfg.height = Int(w.frame.height * scale)
  cfg.showsCursor = false
  let img = try await withCheckedThrowingContinuation { (c: CheckedContinuation<CGImage, Error>) in
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { img, err in img.map { c.resume(returning: $0) } ?? c.resume(throwing: err!) }
  }
  let url = URL(fileURLWithPath: outFile)
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("can't write \(outFile)") }
  CGImageDestinationAddImage(dest, img, nil)
  guard CGImageDestinationFinalize(dest) else { fail("can't write \(outFile)") }
  out(["path": url.path, "width": img.width, "height": img.height, "window": w.title ?? ""])
}

guard AXIsProcessTrusted() else { fail("Accessibility isn't granted to the app running Ryosanki (System Settings > Privacy & Security > Accessibility)") }
AXUIElementSetMessagingTimeout(app, 3)

switch cmd {
case "tree":
  var list: [[String: Any]] = []
  walk(app, depth: depth) { list.append($0.dict) }
  out(["app": target.localizedName ?? "", "pid": target.processIdentifier, "elements": list])
case "wait":
  let (n, ms) = wait(app, arg(2, "element"), timeout)
  out(["element": n.dict, "ms": ms])
case "press":
  let (n, ms) = wait(app, arg(2, "element"), timeout)
  // Some elements (rows, SwiftUI cells) don't take AXPress: then a real click at their centre.
  if AXUIElementPerformAction(n.el, kAXPressAction as CFString) == .success { out(["pressed": n.id, "waited": ms]) }
  front(target); click(n)
  out(["clicked": n.id, "waited": ms])
case "right-click", "menu":
  let (n, ms) = wait(app, arg(2, "element"), timeout)
  front(target); click(n, right: true)
  let m = openMenu(app)
  let list = m.map(items) ?? []
  if cmd == "right-click" { out(["clicked": n.id, "waited": ms, "items": list.map(\.dict)]) }
  guard let m else { fail("no context menu opened on \(n.id)") }
  let item = arg(3, "menu item")
  guard let i = list.first(where: { $0.title == item }) ?? list.first(where: { $0.title?.lowercased() == item.lowercased() }) else {
    AXUIElementPerformAction(m.el, kAXCancelAction as CFString)
    fail("no item \"\(item)\" in the menu: \(list.compactMap(\.title).joined(separator: ", "))")
  }
  AXUIElementPerformAction(i.el, kAXPressAction as CFString)
  out(["picked": i.title ?? "", "waited": ms])
case "type":
  let text = arg(2, "text")
  front(target)
  for ch in text { ch == "\n" ? post(target, 36) : post(target, 0, text: String(ch)) }
  out(["typed": text.count])
case "key":
  let parts = arg(2, "key").lowercased().split(separator: "+").map(String.init)
  var flags: CGEventFlags = []
  for p in parts.dropLast() {
    guard let m = mods[p] else { fail("unknown modifier \"\(p)\"") }
    flags.insert(m)
  }
  guard let code = codes[parts.last!] else { fail("unknown key \"\(parts.last!)\"") }
  front(target)
  post(target, code, flags)
  out(["key": args[2]])
case "menubar":
  // Menu items take AXPress without their menu being open.
  guard let bar = element(attr(app, kAXMenuBarAttribute)) else { fail("no menu bar") }
  var level = children(bar)
  let path = arg(2, "menu path").split(separator: ">").map { $0.trimmingCharacters(in: .whitespaces) }
  for (i, name) in path.enumerated() {
    guard let hit = level.first(where: { attr($0, kAXTitleAttribute) as? String == name }) else {
      fail("no \"\(name)\" in: \(level.compactMap { attr($0, kAXTitleAttribute) as? String }.filter { !$0.isEmpty }.joined(separator: ", "))")
    }
    if i == path.count - 1 {
      let r = AXUIElementPerformAction(hit, kAXPressAction as CFString)
      r == .success ? out(["picked": path.joined(separator: " > ")]) : fail("couldn't press \"\(name)\" (AXError \(r.rawValue))")
    }
    level = children(hit).flatMap { role($0) == kAXMenuRole ? children($0) : [$0] }
  }
case "click-status":
  guard let s = element(attr(app, "AXExtrasMenuBar")), let item = children(s).first else { fail("\(target.localizedName ?? "the app") has no menu bar extra") }
  let n = node(item, "s.0")
  if AXUIElementPerformAction(item, kAXPressAction as CFString) != .success { click(n) }
  out(["clicked": "s.0"])
default:
  break
}
