// hq2-viewer — one native web-view window that shows hq2 review pages next to the
// human's terminal, instead of opening a new browser tab.
//
// Built on demand by the hq2 TUI (`src/tui/viewer/mac-viewer.ts`) with:
//   xcrun swiftc -O -swift-version 5 -o ~/.hq2/bin/hq2-viewer main.swift
//
// Protocol: JSON lines on stdin, exactly one JSON line reply per command on stdout.
//   {"cmd":"open","url":"http://127.0.0.1:4317/..."}  -> {"ok":true} | {"error":"..."}
//   {"cmd":"hide"}                                     -> {"ok":true}
//   {"cmd":"show"}                                     -> {"ok":true} | {"error":"..."}
//       Shows the window again if it still holds a page (a hidden page kept because it had
//       unsaved input, then steered in place by ide2). Never loads anything.
//   {"cmd":"quit"}                                     -> {"ok":true}, then exits
// An optional "id" field on a command is echoed back on its reply.
// EOF on stdin (the TUI exited or died) quits the viewer.
//
// Arguments:
//   --ax-prompt-marker <path>   File recording that the Accessibility prompt was shown once.
//                               When it exists, the viewer never prompts again.

import AppKit
import ApplicationServices
import WebKit

// MARK: - Constants

let groundColor = NSColor(srgbRed: 0x0a / 255.0, green: 0x0a / 255.0, blue: 0x0c / 255.0, alpha: 1)
let allowedHosts: Set<String> = ["127.0.0.1", "localhost"]
let minViewerWidth: CGFloat = 420
let screenShare: CGFloat = 0.45
let dockGap: CGFloat = 6

func isAllowedViewerURL(_ url: URL) -> Bool {
  guard url.scheme?.lowercased() == "http", let host = url.host?.lowercased() else { return false }
  return allowedHosts.contains(host)
}

// MARK: - Page script

/// Injected into every page. Esc is the page's first: the viewer hides only when the page let
/// Esc go unhandled (no preventDefault / stopPropagation) and no editable element had focus,
/// so closing a composer or cancelling an edit never hides the window or loses a draft.
/// `hasUnsavedInput()` lets a hide keep the page loaded instead of unloading typed text.
let pageScriptSource = #"""
(() => {
  if (window.__hq2Viewer) return;
  const TEXT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number",
    "date", "datetime-local", "month", "time", "week"]);
  const isTextField = (el) => el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && TEXT_TYPES.has((el.getAttribute("type") || "").toLowerCase()));
  const isEditable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (isTextField(el)) return !el.disabled && !el.readOnly;
    if (el.tagName === "SELECT") return !el.disabled;
    // Focus inside a frame we can't inspect: assume it's editable.
    return el.tagName === "IFRAME";
  };
  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };
  const post = (msg) => {
    try { window.webkit.messageHandlers.hq2Viewer.postMessage(msg); } catch (_) {}
  };
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const target = (e.composedPath && e.composedPath()[0]) || e.target;
    const editable = e.isComposing || e.keyCode === 229 || isEditable(target) || isEditable(deepActive());
    let stopped = false;
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const orig = e[name];
      e[name] = function () { stopped = true; return orig.apply(this, arguments); };
    }
    // Decide after every page handler ran (this capture listener runs first).
    setTimeout(() => {
      if (!editable && !stopped && !e.defaultPrevented) post("escape");
    }, 0);
  }, true);
  const hasUnsavedInput = () => {
    if (typeof window.__hq2Dirty === "function") {
      try { return Boolean(window.__hq2Dirty()); } catch (_) {}
    }
    for (const el of document.querySelectorAll("textarea, input")) {
      if (!isTextField(el) || el.disabled || el.readOnly) continue;
      if (el.value.trim() !== "" && el.value !== el.defaultValue) return true;
    }
    for (const el of document.querySelectorAll("[contenteditable]")) {
      if (el.isContentEditable && (el.textContent || "").trim() !== "") return true;
    }
    return false;
  };
  Object.defineProperty(window, "__hq2Viewer", { value: Object.freeze({ hasUnsavedInput }) });
})();
"""#

/// Breaks the WKUserContentController -> handler retain cycle.
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: WKScriptMessageHandler?
  init(_ target: WKScriptMessageHandler) { self.target = target }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    target?.userContentController(controller, didReceive: message)
  }
}

// MARK: - Replies

let stdoutLock = NSLock()

func reply(_ payload: [String: Any], id: Any?) {
  var obj = payload
  if let id = id { obj["id"] = id }
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
  stdoutLock.lock()
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  stdoutLock.unlock()
}

// MARK: - Arguments

func argumentValue(_ name: String) -> String? {
  let args = CommandLine.arguments
  guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
  return args[idx + 1]
}

// MARK: - Geometry

/// Height of the primary screen; Accessibility and CoreGraphics use a top-left origin on it.
func primaryScreenHeight() -> CGFloat {
  return NSScreen.screens.first?.frame.height ?? 0
}

/// Converts a top-left-origin global rect (AX / CGWindowList) into Cocoa's bottom-left space.
func cocoaRect(fromTopLeft rect: CGRect) -> NSRect {
  return NSRect(
    x: rect.origin.x,
    y: primaryScreenHeight() - rect.origin.y - rect.height,
    width: rect.width,
    height: rect.height)
}

func screenContaining(_ point: NSPoint) -> NSScreen? {
  return NSScreen.screens.first(where: { NSMouseInRect(point, $0.frame, false) })
}

func screenForRect(_ rect: NSRect) -> NSScreen? {
  var best: NSScreen?
  var bestArea: CGFloat = 0
  for screen in NSScreen.screens {
    let overlap = screen.frame.intersection(rect)
    let area = overlap.isNull ? 0 : overlap.width * overlap.height
    if area > bestArea {
      bestArea = area
      best = screen
    }
  }
  return best ?? screenContaining(NSPoint(x: rect.midX, y: rect.midY))
}

/// Right ~45% of the screen under the mouse (used when the terminal window can't be found).
func fallbackFrame() -> NSRect {
  let screen = screenContaining(NSEvent.mouseLocation) ?? NSScreen.main ?? NSScreen.screens.first
  let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
  let width = max(minViewerWidth, (visible.width * screenShare).rounded())
  return NSRect(x: visible.maxX - width, y: visible.minY, width: width, height: visible.height)
}

/// Docks beside `terminal`: to its right, else its left, else over the right ~45% of its screen.
func dockedFrame(beside terminal: NSRect) -> NSRect {
  guard let screen = screenForRect(terminal) else { return fallbackFrame() }
  let visible = screen.visibleFrame
  let ideal = max(minViewerWidth, (visible.width * screenShare).rounded())
  var y = max(terminal.minY, visible.minY)
  var height = min(terminal.maxY, visible.maxY) - y
  if height < 320 {
    y = visible.minY
    height = visible.height
  }
  let rightSpace = visible.maxX - terminal.maxX - dockGap
  if rightSpace >= minViewerWidth {
    let width = min(ideal, rightSpace)
    return NSRect(x: terminal.maxX + dockGap, y: y, width: width, height: height)
  }
  let leftSpace = terminal.minX - visible.minX - dockGap
  if leftSpace >= minViewerWidth {
    let width = min(ideal, leftSpace)
    return NSRect(x: terminal.minX - dockGap - width, y: y, width: width, height: height)
  }
  // No room on either side: overlap the right part of the terminal's screen.
  return NSRect(x: visible.maxX - ideal, y: visible.minY, width: ideal, height: visible.height)
}

// MARK: - Terminal window lookup

final class TerminalLocator {
  private let promptMarkerPath: String?
  private var promptedThisProcess = false

  init(promptMarkerPath: String?) {
    self.promptMarkerPath = promptMarkerPath
  }

  /// Frame (Cocoa coordinates) of the frontmost app's focused window, if it isn't us.
  func frontmostWindowFrame() -> NSRect? {
    guard let app = NSWorkspace.shared.frontmostApplication,
      app.processIdentifier != ProcessInfo.processInfo.processIdentifier
    else { return nil }
    let pid = app.processIdentifier
    if accessibilityTrusted(), let rect = axFocusedWindowFrame(pid: pid) {
      return rect
    }
    // No Accessibility permission: the window list still exposes bounds (no names needed).
    return windowListFrame(pid: pid)
  }

  /// Checks Accessibility trust, prompting at most once ever (tracked by the marker file).
  private func accessibilityTrusted() -> Bool {
    if AXIsProcessTrusted() { return true }
    if promptedThisProcess { return false }
    promptedThisProcess = true
    if let marker = promptMarkerPath, FileManager.default.fileExists(atPath: marker) {
      return false
    }
    if let marker = promptMarkerPath {
      let dir = (marker as NSString).deletingLastPathComponent
      try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: marker, contents: Data("prompted\n".utf8))
    }
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    return AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
  }

  private func axFocusedWindowFrame(pid: pid_t) -> NSRect? {
    let appElement = AXUIElementCreateApplication(pid)
    var windowRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &windowRef) == .success,
      let windowValue = windowRef, CFGetTypeID(windowValue) == AXUIElementGetTypeID()
    else { return nil }
    let window = windowValue as! AXUIElement
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &posRef) == .success,
      AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sizeRef) == .success,
      let posValue = posRef, let sizeValue = sizeRef,
      CFGetTypeID(posValue) == AXValueGetTypeID(), CFGetTypeID(sizeValue) == AXValueGetTypeID()
    else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posValue as! AXValue, .cgPoint, &origin),
      AXValueGetValue(sizeValue as! AXValue, .cgSize, &size),
      size.width > 0, size.height > 0
    else { return nil }
    return cocoaRect(fromTopLeft: CGRect(origin: origin, size: size))
  }

  private func windowListFrame(pid: pid_t) -> NSRect? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    // Front-to-back order: the first normal-layer window of that app is its frontmost one.
    for info in list {
      guard let owner = info[kCGWindowOwnerPID as String] as? Int, owner == Int(pid),
        let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
        let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
        bounds.width > 100, bounds.height > 100
      else { continue }
      return cocoaRect(fromTopLeft: bounds)
    }
    return nil
  }
}

// MARK: - Window

final class ViewerWindow: NSWindow {
  var onHideRequest: (() -> Void)?
  /// Esc that reached the window unhandled (the page script normally decides; see below).
  var onCancel: (() -> Void)?

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }

  override func cancelOperation(_ sender: Any?) {
    onCancel?()
  }

  override func performClose(_ sender: Any?) {
    onHideRequest?()
  }
}

// MARK: - App

final class ViewerController: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate,
  WKUIDelegate, WKScriptMessageHandler
{
  private var window: ViewerWindow!
  private var webView: WKWebView!
  private var titleObservation: NSKeyValueObservation?
  private let locator: TerminalLocator
  /// The user's own move/resize, remembered for the rest of this viewer process.
  private var userFrame: NSRect?
  private var placingProgrammatically = false
  private var lastPlacedFrame: NSRect?

  init(locator: TerminalLocator) {
    self.locator = locator
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    buildWindow()
    installKeyMonitor()
    startReadingCommands()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return false
  }

  // MARK: Setup

  private func buildWindow() {
    let frame = fallbackFrame()
    window = ViewerWindow(
      contentRect: frame,
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false)
    window.title = "hq2"
    window.titlebarAppearsTransparent = true
    window.backgroundColor = groundColor
    window.appearance = NSAppearance(named: .darkAqua)
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 360, height: 280)
    window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    window.delegate = self
    window.onHideRequest = { [weak self] in self?.hideWindow() }
    window.onCancel = { [weak self] in self?.cancelWithoutPageScript() }

    let config = WKWebViewConfiguration()
    // Persistent on purpose: ide2's review page keeps unsent draft notes in localStorage
    // (`ide2:review-drafts:*`); a non-persistent store would drop them whenever the TUI
    // (and so this viewer) restarts. Auth needs no persistence (fresh /auth URL per open).
    config.websiteDataStore = .default()
    config.userContentController.addUserScript(
      WKUserScript(source: pageScriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController.add(WeakScriptHandler(self), name: "hq2Viewer")
    webView = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
    webView.autoresizingMask = [.width, .height]
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    // Never flash white before the page paints.
    webView.setValue(false, forKey: "drawsBackground")
    if #available(macOS 12.0, *) {
      webView.underPageBackgroundColor = groundColor
    }
    if #available(macOS 13.3, *) {
      webView.isInspectable = true
    }

    let container = NSView(frame: NSRect(origin: .zero, size: frame.size))
    container.wantsLayer = true
    container.layer?.backgroundColor = groundColor.cgColor
    container.autoresizingMask = [.width, .height]
    container.addSubview(webView)
    window.contentView = container
    webView.frame = container.bounds

    titleObservation = webView.observe(\.title, options: [.new]) { [weak self] view, _ in
      let title = view.title ?? ""
      self?.window.title = title.isEmpty ? "hq2" : title
    }
  }

  private func buildMenu() {
    // Accessory apps have no visible menu bar, but key equivalents still route through
    // the main menu — this is what makes copy/paste/select-all work inside the web view.
    let main = NSMenu()
    let appItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "Hide hq2 viewer", action: #selector(hideFromMenu(_:)), keyEquivalent: "w")
      .target = self
    appMenu.addItem(withTitle: "Reload", action: #selector(reloadPage(_:)), keyEquivalent: "r").target = self
    appItem.submenu = appMenu
    main.addItem(appItem)

    let editItem = NSMenuItem()
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
    redo.keyEquivalentModifierMask = [.command, .shift]
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit
    main.addItem(editItem)
    NSApp.mainMenu = main
  }

  private func installKeyMonitor() {
    // Esc is NOT caught here: it goes to the page first (see `pageScriptSource`), so an
    // in-page Esc (close a composer, cancel an edit) never hides the window.
    NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self = self, event.window === self.window else { return event }
      let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
      // Cmd-W always hides (it never quits).
      if flags == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
        self.hideWindow()
        return nil
      }
      return event
    }
  }

  // MARK: Commands

  private func startReadingCommands() {
    let thread = Thread {
      while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        let semaphore = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
          self.handle(line: trimmed)
          semaphore.signal()
        }
        semaphore.wait()
      }
      // stdin closed: the TUI is gone.
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
    thread.name = "hq2-viewer-stdin"
    thread.start()
  }

  private func handle(line: String) {
    guard let data = line.data(using: .utf8),
      let obj = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
    else {
      reply(["error": "invalid JSON command"], id: nil)
      return
    }
    let id = obj["id"]
    switch obj["cmd"] as? String {
    case "open":
      guard let raw = obj["url"] as? String, let url = URL(string: raw) else {
        reply(["error": "open requires a url"], id: id)
        return
      }
      guard isAllowedViewerURL(url) else {
        reply(["error": "only http://127.0.0.1 and http://localhost URLs are allowed"], id: id)
        return
      }
      open(url: url)
      reply(["ok": true], id: id)
    case "hide":
      hideWindow()
      reply(["ok": true], id: id)
    case "show":
      if hasPage() {
        showWindow()
        reply(["ok": true], id: id)
      } else {
        reply(["error": "no page to show"], id: id)
      }
    case "quit":
      reply(["ok": true], id: id)
      NSApp.terminate(nil)
    case let other:
      reply(["error": "unknown command: \(other ?? "(missing)")"], id: id)
    }
  }

  private func open(url: URL) {
    webView.load(URLRequest(url: url))
    showWindow()
  }

  private func hasPage() -> Bool {
    guard let url = webView.url else { return false }
    return isAllowedViewerURL(url)
  }

  private func showWindow() {
    let wasKey = window.isKeyWindow
    if !window.isVisible || window.isMiniaturized {
      if window.isMiniaturized { window.deminiaturize(nil) }
      place()
    }
    if wasKey {
      window.makeKeyAndOrderFront(nil)
    } else {
      // Show beside the terminal without taking keyboard focus from it.
      window.orderFrontRegardless()
    }
  }

  private func place() {
    let target: NSRect
    if let remembered = userFrame, screenForRect(remembered) != nil {
      target = remembered
    } else if let terminal = locator.frontmostWindowFrame() {
      target = dockedFrame(beside: terminal)
    } else {
      target = fallbackFrame()
    }
    placingProgrammatically = true
    window.setFrame(target, display: true)
    lastPlacedFrame = window.frame
    placingProgrammatically = false
  }

  private func hideWindow() {
    window.orderOut(nil)
    unloadUnlessUnsaved()
  }

  /// Unloads the page so live review pages (ide2) disconnect: hq2 then opens the next artifact
  /// through this window again instead of steering a hidden tab. A page with unsaved input is
  /// kept (hq2 sends `show` when ide2 reports it steered an existing tab).
  private func unloadUnlessUnsaved() {
    guard let pageURL = webView.url, isAllowedViewerURL(pageURL) else { return }
    let check = "(window.__hq2Viewer ? window.__hq2Viewer.hasUnsavedInput() : false) === true"
    webView.evaluateJavaScript(check) { [weak self] result, _ in
      guard let self = self else { return }
      // Shown again, or another page loaded, while we asked: leave it alone.
      guard !self.window.isVisible, self.webView.url == pageURL else { return }
      if (result as? Bool) == true { return }
      self.webView.load(URLRequest(url: URL(string: "about:blank")!))
    }
  }

  /// Esc that reached the window's responder chain. Pages with the viewer script decide via
  /// `userContentController(_:didReceive:)`, so only a page without it (blank, error, still
  /// loading) hides here.
  private func cancelWithoutPageScript() {
    guard hasPage() else {
      hideWindow()
      return
    }
    webView.evaluateJavaScript("typeof window.__hq2Viewer === 'object'") { [weak self] result, _ in
      guard let self = self, (result as? Bool) != true else { return }
      self.hideWindow()
    }
  }

  // MARK: WKScriptMessageHandler

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "hq2Viewer", message.frameInfo.isMainFrame,
      let body = message.body as? String
    else { return }
    if body == "escape", window.isVisible, window.isKeyWindow {
      hideWindow()
    }
  }

  @objc private func hideFromMenu(_ sender: Any?) { hideWindow() }
  @objc private func reloadPage(_ sender: Any?) { webView.reload() }

  // MARK: NSWindowDelegate

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    hideWindow()
    return false
  }

  func windowDidMove(_ notification: Notification) { rememberUserFrame() }
  func windowDidResize(_ notification: Notification) { rememberUserFrame() }

  /// Records a move/resize made by the human (not by `place()`), for the rest of the session.
  private func rememberUserFrame() {
    guard !placingProgrammatically, window.isVisible, window.frame != lastPlacedFrame else { return }
    userFrame = window.frame
  }

  // MARK: WKNavigationDelegate / WKUIDelegate

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    // Subresource frames (about:blank, data:, blob: iframes in sandboxed previews) stay inside.
    if navigationAction.targetFrame?.isMainFrame == false || ["about", "data", "blob"].contains(scheme) {
      decisionHandler(.allow)
      return
    }
    if isAllowedViewerURL(url) {
      decisionHandler(.allow)
      return
    }
    // Anything else (PR links, docs) belongs in the human's real browser.
    if ["http", "https", "mailto"].contains(scheme) {
      NSWorkspace.shared.open(url)
    }
    decisionHandler(.cancel)
  }

  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    // target=_blank / window.open: local pages replace the current one; others go to the browser.
    if let url = navigationAction.request.url {
      if isAllowedViewerURL(url) {
        webView.load(URLRequest(url: url))
      } else if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
        NSWorkspace.shared.open(url)
      }
    }
    return nil
  }
}

// MARK: - Main

setvbuf(stdout, nil, _IONBF, 0)
signal(SIGPIPE, SIG_IGN)

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = ViewerController(locator: TerminalLocator(promptMarkerPath: argumentValue("--ax-prompt-marker")))
app.delegate = controller
app.run()
