import InkFFI
import SwiftRs
import Tauri
import UIKit
import WebKit
import os

// Wet-ink layer over the WKWebView (docs/spike-ipad-ink.md, variant B).
//
// Pencil touches are taken by PencilRecognizer and drawn natively into InkOverlayView;
// finger touches pass through to the webview (pan/zoom in JS). A finished stroke is sent
// to JS ("strokeEnded"), JS renders it as dry ink and calls inkCommitted(id) — only then
// the wet stroke is removed, so there is no gap between the two.
//
// Geometry comes from crates/ink through its C ABI — the same code JS uses for dry ink.

// MARK: - Command args

struct CameraArgs: Decodable {
  let x: Double
  let y: Double
  let scale: Double
}

struct EnabledArgs: Decodable {
  let enabled: Bool
  /// Pencil touches above this y (toolbar) go to the webview.
  let excludeTop: Double?
}

struct DebugArgs: Decodable {
  let keepWet: Bool
}

struct CommitArgs: Decodable {
  let id: Int
}

struct ToolDef: Decodable {
  let name: String
  let color: String
  let opacity: Double
  let size: Double
  let thinning: Double
  let smoothing: Double
  let streamline: Double
  let simulatePressure: Bool
  let tiltWidth: Double

  static let fallback = ToolDef(
    name: "pen", color: "#1d1d1f", opacity: 1, size: 4, thinning: 0.6, smoothing: 0.5,
    streamline: 0.3, simulatePressure: false, tiltWidth: 0)
}

struct ToolsArgs: Decodable {
  let tools: [ToolDef]
  let current: Int
}

// MARK: - Events

struct StrokeBeganEvent: Encodable {
  let id: Int
}

struct StrokeStats: Encodable {
  /// Coalesced samples in the stroke.
  let samples: Int
  let durationMs: Double
  let samplesPerSec: Double
  let avgPredicted: Double
  /// Touch timestamp → wet path handed to Core Animation.
  let avgProcessMs: Double
  let maxProcessMs: Double
  let avgOutlineMs: Double
  let displayFps: Double
  let maxFrameGapMs: Double
}

struct StrokeEndedEvent: Encodable {
  let id: Int
  let tool: Int
  let stride: Int
  /// Board coordinates: x, y, pressure, tilt per sample.
  let points: [Double]
  /// crates/ink checksum of the final wet outline, as hex.
  let checksum: String
  let stats: StrokeStats
}

struct ToolEvent: Encodable {
  let current: Int
  let source: String
}

struct ReadyInfo: Encodable {
  let sinceProcessStartMs: Double
  let model: String
  let system: String
  let maxFps: Int
}

// MARK: - Helpers

private let pointStride = 4

private func onMain(_ f: @escaping () -> Void) {
  if Thread.isMainThread { f() } else { DispatchQueue.main.async(execute: f) }
}

private func noAnimation(_ f: () -> Void) {
  CATransaction.begin()
  CATransaction.setDisableActions(true)
  f()
  CATransaction.commit()
}

private func color(hex: String) -> CGColor {
  let s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
  let v = UInt32(s, radix: 16) ?? 0
  return CGColor(
    red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255,
    blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

private func processStartTime() -> TimeInterval? {
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return nil }
  let tv = info.kp_proc.p_starttime
  return TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000
}

private func machineModel() -> String {
  var u = utsname()
  uname(&u)
  return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
}

/// Same construction as JS `outlinePath`: quadratic curves through outline midpoints.
private func outlinePath(_ o: UnsafeBufferPointer<Double>, count n: Int) -> CGPath {
  let path = CGMutablePath()
  guard n > 1 else { return path }
  path.move(to: CGPoint(x: o[0], y: o[1]))
  for i in 0..<n {
    let j = (i + 1) % n
    let x0 = o[2 * i], y0 = o[2 * i + 1], x1 = o[2 * j], y1 = o[2 * j + 1]
    path.addQuadCurve(
      to: CGPoint(x: (x0 + x1) / 2, y: (y0 + y1) / 2), control: CGPoint(x: x0, y: y0))
  }
  path.closeSubpath()
  return path
}

// MARK: - Views

final class InkOverlayView: UIView {
  /// Board space: the camera transform is applied here, wet strokes are its sublayers.
  let board = CALayer()
  let hover = CAShapeLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    board.anchorPoint = .zero
    layer.addSublayer(board)
    hover.fillColor = nil
    hover.lineWidth = 1
    hover.strokeColor = UIColor.systemGray.cgColor
    hover.isHidden = true
    layer.addSublayer(hover)
  }

  required init?(coder: NSCoder) { fatalError() }

  override func layoutSubviews() {
    super.layoutSubviews()
    noAnimation {
      board.bounds = bounds
      board.position = .zero
    }
  }

  func setCamera(x: Double, y: Double, scale: Double) {
    noAnimation { board.setAffineTransform(CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x, ty: y)) }
  }
}

protocol PencilRecognizerHandler: AnyObject {
  func pencilBegan(_ touch: UITouch, _ event: UIEvent)
  func pencilMoved(_ touch: UITouch, _ event: UIEvent)
  func pencilEnded(_ touch: UITouch, _ event: UIEvent)
  func pencilCancelled()
}

/// Recognizes immediately on pencil touch-down so the webview never acts on pencil touches.
final class PencilRecognizer: UIGestureRecognizer {
  weak var handler: PencilRecognizerHandler?
  private var tracked: UITouch?

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    guard tracked == nil, let touch = touches.first else {
      touches.forEach { ignore($0, for: event) }
      return
    }
    tracked = touch
    handler?.pencilBegan(touch, event)
    state = .began
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    guard let t = tracked, touches.contains(t) else { return }
    handler?.pencilMoved(t, event)
    state = .changed
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    guard let t = tracked, touches.contains(t) else { return }
    handler?.pencilEnded(t, event)
    tracked = nil
    state = .ended
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    guard let t = tracked, touches.contains(t) else { return }
    handler?.pencilCancelled()
    tracked = nil
    state = .cancelled
  }

  override func reset() {
    super.reset()
    tracked = nil
  }
}

// MARK: - Plugin

private final class ActiveStroke {
  let id: Int
  let tool: Int
  let layer: CAShapeLayer
  let start: TimeInterval
  var points: [Double] = []
  var predictedTotal = 0
  var renders = 0
  var processTotal = 0.0
  var processMax = 0.0
  var outlineTotal = 0.0

  init(id: Int, tool: Int, layer: CAShapeLayer, start: TimeInterval) {
    self.id = id
    self.tool = tool
    self.layer = layer
    self.start = start
  }
}

class InkPlugin: Plugin, PencilRecognizerHandler, UIGestureRecognizerDelegate,
  UIPencilInteractionDelegate
{
  private let signposter = OSSignposter(subsystem: "dev.ntpd.inkspike", category: .pointsOfInterest)
  private weak var webview: WKWebView?
  private let overlay = InkOverlayView()
  private let recognizer = PencilRecognizer()
  private var hoverRecognizer: UIHoverGestureRecognizer?

  private var enabled = false
  private var excludeTop: CGFloat = 0
  private var keepWet = false
  private var camera = (x: 0.0, y: 0.0, scale: 1.0)
  private var tools = [ToolDef.fallback]
  private var currentTool = 0

  private var nextId = 1
  private var active: ActiveStroke?
  private var wet: [Int: CAShapeLayer] = [:]
  private var outline = [Double](repeating: 0, count: 16384)

  private var displayLink: CADisplayLink?
  private var frames = 0
  private var firstFrame: CFTimeInterval = 0
  private var lastFrame: CFTimeInterval = 0
  private var maxFrameGap: CFTimeInterval = 0

  override func load(webview: WKWebView) {
    onMain { self.attach(to: webview) }
  }

  private func attach(to webview: WKWebView) {
    self.webview = webview
    let scroll = webview.scrollView
    scroll.isScrollEnabled = false
    scroll.bounces = false
    scroll.contentInsetAdjustmentBehavior = .never

    overlay.frame = webview.bounds
    overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    overlay.isHidden = true
    webview.addSubview(overlay)

    recognizer.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.pencil.rawValue)]
    recognizer.cancelsTouchesInView = true
    recognizer.delaysTouchesBegan = false
    recognizer.delaysTouchesEnded = false
    recognizer.delegate = self
    recognizer.handler = self
    recognizer.isEnabled = false
    webview.addGestureRecognizer(recognizer)

    let pencil = UIPencilInteraction()
    pencil.delegate = self
    webview.addInteraction(pencil)

    let hover = UIHoverGestureRecognizer(target: self, action: #selector(onHover(_:)))
    hover.isEnabled = false
    webview.addGestureRecognizer(hover)
    hoverRecognizer = hover
  }

  // MARK: Commands

  @objc public func appReady(_ invoke: Invoke) {
    signposter.emitEvent("appReady")
    let since = processStartTime().map { (Date().timeIntervalSince1970 - $0) * 1000 } ?? -1
    onMain {
      invoke.resolve(
        ReadyInfo(
          sinceProcessStartMs: since, model: machineModel(),
          system: "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
          maxFps: UIScreen.main.maximumFramesPerSecond))
    }
  }

  @objc public func setEnabled(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(EnabledArgs.self)
    onMain {
      self.enabled = args.enabled
      self.excludeTop = CGFloat(args.excludeTop ?? 0)
      self.recognizer.isEnabled = args.enabled
      self.hoverRecognizer?.isEnabled = args.enabled
      self.overlay.isHidden = !args.enabled
      if !args.enabled { self.clearWet() }
      invoke.resolve()
    }
  }

  @objc public func setCamera(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CameraArgs.self)
    onMain {
      self.camera = (args.x, args.y, args.scale)
      self.overlay.setCamera(x: args.x, y: args.y, scale: args.scale)
      invoke.resolve()
    }
  }

  @objc public func setTools(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ToolsArgs.self)
    onMain {
      if !args.tools.isEmpty {
        self.tools = args.tools
        self.currentTool = min(max(args.current, 0), args.tools.count - 1)
      }
      invoke.resolve()
    }
  }

  @objc public func setDebug(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DebugArgs.self)
    onMain {
      self.keepWet = args.keepWet
      self.clearWet()
      invoke.resolve()
    }
  }

  @objc public func inkCommitted(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CommitArgs.self)
    onMain {
      if !self.keepWet, let layer = self.wet.removeValue(forKey: args.id) {
        noAnimation { layer.removeFromSuperlayer() }
      }
      invoke.resolve()
    }
  }

  private func clearWet() {
    noAnimation { wet.values.forEach { $0.removeFromSuperlayer() } }
    wet.removeAll()
  }

  // MARK: Pencil strokes

  func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    g !== recognizer || touch.location(in: overlay).y > excludeTop
  }

  func pencilBegan(_ touch: UITouch, _ event: UIEvent) {
    let tool = tools[currentTool]
    let layer = CAShapeLayer()
    layer.fillColor = color(hex: tool.color)
    layer.opacity = Float(tool.opacity)
    noAnimation { overlay.board.addSublayer(layer) }
    overlay.hover.isHidden = true

    let stroke = ActiveStroke(id: nextId, tool: currentTool, layer: layer, start: touch.timestamp)
    nextId += 1
    active = stroke
    append(event.coalescedTouches(for: touch) ?? [touch], to: &stroke.points)
    render(stroke, predicted: event.predictedTouches(for: touch) ?? [], latest: touch, last: false)
    startDisplayLink()
    try? trigger("strokeBegan", data: StrokeBeganEvent(id: stroke.id))
  }

  func pencilMoved(_ touch: UITouch, _ event: UIEvent) {
    guard let stroke = active else { return }
    append(event.coalescedTouches(for: touch) ?? [touch], to: &stroke.points)
    render(stroke, predicted: event.predictedTouches(for: touch) ?? [], latest: touch, last: false)
  }

  func pencilEnded(_ touch: UITouch, _ event: UIEvent) {
    guard let stroke = active else { return }
    active = nil
    // Lift-off samples carry zero force; like the web path, they are not added.
    let checksum = render(stroke, predicted: [], latest: touch, last: true)
    let fps = stopDisplayLink()
    if keepWet {
      stroke.layer.fillColor = UIColor.systemPink.cgColor
      stroke.layer.opacity = 0.5
    }
    wet[stroke.id] = stroke.layer

    let samples = stroke.points.count / pointStride
    let duration = (touch.timestamp - stroke.start) * 1000
    let renders = Double(max(stroke.renders, 1))
    let stats = StrokeStats(
      samples: samples, durationMs: duration,
      samplesPerSec: duration > 0 ? Double(samples) / duration * 1000 : 0,
      avgPredicted: Double(stroke.predictedTotal) / renders,
      avgProcessMs: stroke.processTotal / renders, maxProcessMs: stroke.processMax,
      avgOutlineMs: stroke.outlineTotal / renders,
      displayFps: fps, maxFrameGapMs: maxFrameGap * 1000)
    try? trigger(
      "strokeEnded",
      data: StrokeEndedEvent(
        id: stroke.id, tool: stroke.tool, stride: pointStride, points: stroke.points,
        checksum: String(checksum, radix: 16), stats: stats))
  }

  func pencilCancelled() {
    guard let stroke = active else { return }
    active = nil
    _ = stopDisplayLink()
    noAnimation { stroke.layer.removeFromSuperlayer() }
    try? trigger("strokeCancelled", data: StrokeBeganEvent(id: stroke.id))
  }

  private func append(_ touches: [UITouch], to points: inout [Double]) {
    for t in touches {
      let p = t.preciseLocation(in: overlay)
      points.append((p.x - camera.x) / camera.scale)
      points.append((p.y - camera.y) / camera.scale)
      points.append(t.maximumPossibleForce > 0 ? t.force / t.maximumPossibleForce : -1)
      points.append(1 - t.altitudeAngle / (.pi / 2))
    }
  }

  /// Rebuilds the wet path; returns the crates/ink checksum of the outline.
  @discardableResult
  private func render(_ stroke: ActiveStroke, predicted: [UITouch], latest: UITouch, last: Bool)
    -> UInt64
  {
    var points = stroke.points
    append(predicted, to: &points)
    let tool = tools[min(stroke.tool, tools.count - 1)]
    var options = NtpdInkOptions(
      size: tool.size, thinning: tool.thinning, smoothing: tool.smoothing,
      streamline: tool.streamline, taper_start: 0, taper_end: 0, tilt_width: tool.tiltWidth,
      simulate_pressure: tool.simulatePressure, cap_start: true, cap_end: true, last: last)

    let t0 = CACurrentMediaTime()
    let count = points.count / pointStride
    var n = computeOutline(points, count: count, options: &options)
    if n * 2 > outline.count {
      outline = [Double](repeating: 0, count: n * 4)
      n = computeOutline(points, count: count, options: &options)
    }
    let (path, checksum) = outline.withUnsafeBufferPointer { o in
      (outlinePath(o, count: n), ntpd_ink_checksum(o.baseAddress, n))
    }
    let t1 = CACurrentMediaTime()
    noAnimation { stroke.layer.path = path }

    let process = (CACurrentMediaTime() - latest.timestamp) * 1000
    stroke.renders += 1
    stroke.predictedTotal += predicted.count
    stroke.outlineTotal += (t1 - t0) * 1000
    stroke.processTotal += process
    stroke.processMax = max(stroke.processMax, process)
    return checksum
  }

  private func computeOutline(_ points: [Double], count: Int, options: inout NtpdInkOptions) -> Int
  {
    let capacity = outline.count / 2
    return points.withUnsafeBufferPointer { p in
      outline.withUnsafeMutableBufferPointer { o in
        ntpd_ink_outline(p.baseAddress, count, pointStride, &options, o.baseAddress, capacity)
      }
    }
  }

  // MARK: 120 Hz

  private func startDisplayLink() {
    guard displayLink == nil else { return }
    frames = 0
    maxFrameGap = 0
    let link = CADisplayLink(target: self, selector: #selector(onFrame(_:)))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  @objc private func onFrame(_ link: CADisplayLink) {
    if frames == 0 {
      firstFrame = link.timestamp
    } else {
      maxFrameGap = max(maxFrameGap, link.timestamp - lastFrame)
    }
    lastFrame = link.timestamp
    frames += 1
  }

  /// Stops the display link; returns the average frame rate while it ran.
  private func stopDisplayLink() -> Double {
    displayLink?.invalidate()
    displayLink = nil
    let span = lastFrame - firstFrame
    return frames > 1 && span > 0 ? Double(frames - 1) / span : 0
  }

  // MARK: Pencil gestures

  private func cycleTool(_ source: String) {
    guard enabled, tools.count > 1 else { return }
    currentTool = (currentTool + 1) % tools.count
    try? trigger("tool", data: ToolEvent(current: currentTool, source: source))
  }

  func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
    cycleTool("doubleTap")
  }

  @available(iOS 17.5, *)
  func pencilInteraction(
    _ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap
  ) {
    cycleTool("doubleTap")
  }

  @available(iOS 17.5, *)
  func pencilInteraction(
    _ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze
  ) {
    if squeeze.phase == .ended { cycleTool("squeeze") }
  }

  @objc private func onHover(_ g: UIHoverGestureRecognizer) {
    switch g.state {
    case .began, .changed:
      guard active == nil else { return }
      let p = g.location(in: overlay)
      let tool = tools[currentTool]
      var r = tool.size * camera.scale / 2
      if #available(iOS 16.1, *) {
        // Closer to the screen → circle shrinks toward the real tip size.
        r *= 1 + Double(g.zOffset) * 2
      }
      noAnimation {
        overlay.hover.path = CGPath(
          ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r), transform: nil)
        overlay.hover.isHidden = false
      }
    default:
      noAnimation { overlay.hover.isHidden = true }
    }
  }
}

@_cdecl("init_plugin_ink")
public func initPlugin() -> Plugin {
  return InkPlugin()
}
