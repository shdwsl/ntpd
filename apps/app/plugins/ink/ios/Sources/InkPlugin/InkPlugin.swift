import InkFFI
import SwiftRs
import Tauri
import UIKit
import WebKit

// Wet ink for the board (ARCHITECTURE §7; measured in docs/spike-ipad-ink-results.md).
//
// While a drawing tool is active, Pencil touches inside the board (minus its toolbars) are taken
// by PencilRecognizer and drawn here, over the webview, in a layer that follows the board's
// camera; fingers go on to the webview (pan, pinch). A finished stroke goes to JS
// ("strokeEnded"), which saves it; once the core's dry stroke is on screen JS calls
// inkCommitted(id) and only then the wet one goes, so there is no gap.
//
// Geometry is crates/ink through its C ABI: the same code as the dry ink. Holding the Pencil
// still at the end of a stroke snaps it to a shape (ntpd_ink_recognize), as on desktop.

// MARK: - Command args

struct CameraArgs: Decodable {
  let x: Double
  let y: Double
  let scale: Double
}

struct EnabledArgs: Decodable {
  let enabled: Bool
  /// Where the Pencil draws: the board, `[x, y, w, h]` in webview points.
  let area: [Double]?
  /// Toolbars over the board: Pencil touches there go to the webview.
  let exclude: [[Double]]?
}

struct CommitArgs: Decodable {
  let id: Int
}

/// The drawing tool; options mirror `ink::options` in crates/api (sent by ink.ts).
struct ToolArgs: Decodable {
  let tool: String
  let color: String
  let opacity: Double
  let size: Double
  let thinning: Double
  let smoothing: Double
  let streamline: Double
  let simulatePressure: Bool
  let tiltWidth: Double

  static let fallback = ToolArgs(
    tool: "pen", color: "#1d1d1f", opacity: 1, size: 4, thinning: 0.6, smoothing: 0.5,
    streamline: 0.3, simulatePressure: false, tiltWidth: 0)
}

// MARK: - Events

struct StrokeIdEvent: Encodable {
  let id: Int
}

struct StrokeEndedEvent: Encodable {
  let id: Int
  let tool: String
  /// Board coordinates: x, y, pressure (< 0: none), tilt per point.
  let points: [Double]
}

struct PencilEvent: Encodable {
  /// "tap" (double tap) or "squeeze".
  let gesture: String
  /// What the user chose in Settings › Apple Pencil: switchEraser, switchPrevious,
  /// showColorPalette, showInkAttributes, showContextualPalette, runSystemShortcut, ignore.
  let action: String
}

struct AvailableInfo: Encodable {
  /// Settings › Apple Pencil › "Only Draw with Apple Pencil".
  let pencilOnly: Bool
}

// MARK: - Helpers

private let stride = 4
private let holdSeconds = 0.6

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
  let v = UInt32(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) ?? 0
  return CGColor(
    red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255,
    blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

private func rect(_ r: [Double]) -> CGRect? {
  r.count == 4 ? CGRect(x: r[0], y: r[1], width: r[2], height: r[3]) : nil
}

/// Same construction as `outlinePath` in ink.ts: quadratic curves through outline midpoints.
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

private func actionName(_ a: UIPencilPreferredAction) -> String {
  switch a {
  case .ignore: return "ignore"
  case .switchEraser: return "switchEraser"
  case .switchPrevious: return "switchPrevious"
  case .showColorPalette: return "showColorPalette"
  default:
    if #available(iOS 17.5, *) {
      switch a {
      case .showInkAttributes: return "showInkAttributes"
      case .showContextualPalette: return "showContextualPalette"
      case .runSystemShortcut: return "runSystemShortcut"
      default: break
      }
    }
    return "ignore"
  }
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
    noAnimation {
      board.setAffineTransform(CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x, ty: y))
    }
  }
}

protocol PencilRecognizerHandler: AnyObject {
  func pencilBegan(_ touch: UITouch, _ event: UIEvent)
  func pencilMoved(_ touch: UITouch, _ event: UIEvent)
  func pencilEnded(_ touch: UITouch, _ event: UIEvent)
  func pencilCancelled()
}

/// Recognizes immediately on Pencil touch-down so the webview never acts on Pencil touches.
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

/// Swallows direct touches that look like a resting palm (large contact radius, or while the
/// Pencil is drawing / hovering / just lifted) so WKWebView does not pan or pinch under the hand.
final class PalmRejectRecognizer: UIGestureRecognizer {
  private var tracked = Set<UITouch>()

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    tracked.formUnion(touches)
    state = state == .possible ? .began : .changed
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    guard !tracked.isEmpty else { return }
    state = .changed
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    tracked.subtract(touches)
    if tracked.isEmpty { state = .ended }
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    tracked.subtract(touches)
    if tracked.isEmpty { state = .cancelled }
  }

  override func reset() {
    super.reset()
    tracked.removeAll()
  }
}

// MARK: - Plugin

private final class ActiveStroke {
  let id: Int
  let tool: ToolArgs
  let layer: CAShapeLayer
  var points: [Double] = []
  /// Snapped to a shape: the Pencil's further movement is ignored.
  var snapped = false
  /// Where the Pencil last stood still, for hold-to-shape.
  var still = CGPoint.zero

  init(id: Int, tool: ToolArgs, layer: CAShapeLayer) {
    self.id = id
    self.tool = tool
    self.layer = layer
  }
}

class InkPlugin: Plugin, PencilRecognizerHandler, UIGestureRecognizerDelegate,
  UIPencilInteractionDelegate
{
  private weak var webview: WKWebView?
  private let overlay = InkOverlayView()
  private let recognizer = PencilRecognizer()
  private let palmRejector = PalmRejectRecognizer()
  private var hoverRecognizer: UIHoverGestureRecognizer?

  private var enabled = false
  private var area = CGRect.null
  private var exclude: [CGRect] = []
  private var camera = (x: 0.0, y: 0.0, scale: 1.0)
  private var tool = ToolArgs.fallback

  private var nextId = 1
  private var active: ActiveStroke?
  private var hold: Timer?
  private var wet: [Int: CAShapeLayer] = [:]
  private var outline = [Double](repeating: 0, count: 16384)
  private var lastPencilTime: CFTimeInterval = 0
  private var pencilHovering = false

  override func load(webview: WKWebView) {
    onMain { self.attach(to: webview) }
  }

  private func attach(to webview: WKWebView) {
    self.webview = webview
    // An app, not a page: no rubber-banding of the whole UI.
    webview.scrollView.bounces = false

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

    palmRejector.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    palmRejector.cancelsTouchesInView = true
    palmRejector.delaysTouchesBegan = false
    palmRejector.delaysTouchesEnded = false
    palmRejector.delegate = self
    palmRejector.isEnabled = false
    webview.addGestureRecognizer(palmRejector)

    let pencil = UIPencilInteraction()
    pencil.delegate = self
    webview.addInteraction(pencil)

    let hover = UIHoverGestureRecognizer(target: self, action: #selector(onHover(_:)))
    hover.isEnabled = false
    webview.addGestureRecognizer(hover)
    hoverRecognizer = hover
  }

  // MARK: Commands

  @objc public func available(_ invoke: Invoke) {
    onMain { invoke.resolve(AvailableInfo(pencilOnly: UIPencilInteraction.prefersPencilOnlyDrawing)) }
  }

  @objc public func setEnabled(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(EnabledArgs.self)
    onMain {
      self.enabled = args.enabled
      self.area = args.area.flatMap(rect) ?? .infinite
      self.exclude = (args.exclude ?? []).compactMap(rect)
      self.recognizer.isEnabled = args.enabled
      self.palmRejector.isEnabled = args.enabled
      self.hoverRecognizer?.isEnabled = args.enabled
      self.overlay.isHidden = !args.enabled
      if !args.enabled {
        self.pencilHovering = false
        self.clearWet()
      }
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

  @objc public func setTool(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ToolArgs.self)
    onMain {
      self.tool = args
      invoke.resolve()
    }
  }

  @objc public func inkCommitted(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CommitArgs.self)
    onMain {
      if let layer = self.wet.removeValue(forKey: args.id) {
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
    if g === recognizer {
      let p = touch.location(in: overlay)
      return area.contains(p) && !exclude.contains { $0.contains(p) }
    }
    if g === palmRejector {
      let p = touch.location(in: overlay)
      guard area.contains(p) && !exclude.contains(where: { $0.contains(p) }) else { return false }
      // Reject genuinely palm-sized touches, or direct touches while the Pencil is actively drawing / just lifted.
      // Do NOT block on `pencilHovering` or small radii so 1-finger pan and 2-finger pinch work right away.
      if touch.majorRadius > 34 { return true }
      if active != nil { return true }
      if CACurrentMediaTime() - lastPencilTime < 0.15 { return true }
      return false
    }
    return true
  }

  func gestureRecognizer(
    _ g: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool {
    (g === recognizer && other === palmRejector) || (g === palmRejector && other === recognizer)
  }

  func pencilBegan(_ touch: UITouch, _ event: UIEvent) {
    lastPencilTime = CACurrentMediaTime()
    let layer = CAShapeLayer()
    layer.fillColor = color(hex: tool.color)
    layer.opacity = Float(tool.opacity)
    noAnimation { overlay.board.addSublayer(layer) }
    overlay.hover.isHidden = true

    let stroke = ActiveStroke(id: nextId, tool: tool, layer: layer)
    nextId += 1
    stroke.still = touch.location(in: overlay)
    active = stroke
    append(event.coalescedTouches(for: touch) ?? [touch], to: &stroke.points)
    render(stroke, predicted: event.predictedTouches(for: touch) ?? [], last: false)
    restartHold()
    try? trigger("strokeBegan", data: StrokeIdEvent(id: stroke.id))
  }

  func pencilMoved(_ touch: UITouch, _ event: UIEvent) {
    guard let stroke = active, !stroke.snapped else { return }
    lastPencilTime = CACurrentMediaTime()
    append(event.coalescedTouches(for: touch) ?? [touch], to: &stroke.points)
    render(stroke, predicted: event.predictedTouches(for: touch) ?? [], last: false)
    let p = touch.location(in: overlay)
    if hypot(p.x - stroke.still.x, p.y - stroke.still.y) > 4 {
      stroke.still = p
      restartHold()
    }
  }

  func pencilEnded(_ touch: UITouch, _ event: UIEvent) {
    guard let stroke = active else { return }
    active = nil
    lastPencilTime = CACurrentMediaTime()
    hold?.invalidate()
    // Lift-off samples carry zero force; like the web path, they are not added.
    render(stroke, predicted: [], last: true)
    wet[stroke.id] = stroke.layer
    try? trigger(
      "strokeEnded",
      data: StrokeEndedEvent(id: stroke.id, tool: stroke.tool.tool, points: stroke.points))
  }

  func pencilCancelled() {
    guard let stroke = active else { return }
    active = nil
    lastPencilTime = CACurrentMediaTime()
    hold?.invalidate()
    noAnimation { stroke.layer.removeFromSuperlayer() }
    try? trigger("strokeCancelled", data: StrokeIdEvent(id: stroke.id))
  }

  private func restartHold() {
    hold?.invalidate()
    hold = Timer.scheduledTimer(withTimeInterval: holdSeconds, repeats: false) { [weak self] _ in
      self?.snap()
    }
  }

  /// Held still: if the stroke so far is a shape, it becomes that shape.
  private func snap() {
    guard let stroke = active, !stroke.snapped else { return }
    let count = stroke.points.count / stride
    var out = [Double](repeating: 0, count: 512 * stride)
    var n = 0
    var shape = stroke.points.withUnsafeBufferPointer { p in
      out.withUnsafeMutableBufferPointer { o in
        ntpd_ink_recognize(p.baseAddress, count, stride, o.baseAddress, 512, &n)
      }
    }
    if shape != 0 && n > 512 {
      out = [Double](repeating: 0, count: n * stride)
      let cap = n
      shape = stroke.points.withUnsafeBufferPointer { p in
        out.withUnsafeMutableBufferPointer { o in
          ntpd_ink_recognize(p.baseAddress, count, stride, o.baseAddress, cap, &n)
        }
      }
    }
    guard shape != 0 else { return }
    stroke.points = Array(out.prefix(n * stride))
    stroke.snapped = true
    render(stroke, predicted: [], last: true)
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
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

  private func render(_ stroke: ActiveStroke, predicted: [UITouch], last: Bool) {
    var points = stroke.points
    append(predicted, to: &points)
    let t = stroke.tool
    var options = NtpdInkOptions(
      size: t.size, thinning: t.thinning, smoothing: t.smoothing, streamline: t.streamline,
      taper_start: 0, taper_end: 0, tilt_width: t.tiltWidth,
      simulate_pressure: t.simulatePressure, cap_start: true, cap_end: true, last: last)
    let count = points.count / stride
    var n = computeOutline(points, count: count, options: &options)
    if n * 2 > outline.count {
      outline = [Double](repeating: 0, count: n * 4)
      n = computeOutline(points, count: count, options: &options)
    }
    let path = outline.withUnsafeBufferPointer { outlinePath($0, count: n) }
    noAnimation { stroke.layer.path = path }
  }

  private func computeOutline(_ points: [Double], count: Int, options: inout NtpdInkOptions)
    -> Int
  {
    let capacity = outline.count / 2
    return points.withUnsafeBufferPointer { p in
      outline.withUnsafeMutableBufferPointer { o in
        ntpd_ink_outline(p.baseAddress, count, stride, &options, o.baseAddress, capacity)
      }
    }
  }

  // MARK: Pencil gestures (JS decides what they do)

  func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
    try? trigger(
      "pencil",
      data: PencilEvent(gesture: "tap", action: actionName(UIPencilInteraction.preferredTapAction)))
  }

  @available(iOS 17.5, *)
  func pencilInteraction(
    _ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap
  ) {
    try? trigger(
      "pencil",
      data: PencilEvent(gesture: "tap", action: actionName(UIPencilInteraction.preferredTapAction)))
  }

  @available(iOS 17.5, *)
  func pencilInteraction(
    _ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze
  ) {
    guard squeeze.phase == .ended else { return }
    try? trigger(
      "pencil",
      data: PencilEvent(
        gesture: "squeeze", action: actionName(UIPencilInteraction.preferredSqueezeAction)))
  }

  @objc private func onHover(_ g: UIHoverGestureRecognizer) {
    switch g.state {
    case .began, .changed:
      let p = g.location(in: overlay)
      let inBoard = area.contains(p) && !exclude.contains { $0.contains(p) }
      pencilHovering = inBoard
      guard active == nil, inBoard else {
        noAnimation { overlay.hover.isHidden = true }
        return
      }
      var r = tool.size * camera.scale / 2
      if #available(iOS 16.1, *) {
        // Closer to the screen → the circle shrinks toward the real tip size.
        r *= 1 + Double(g.zOffset) * 2
      }
      noAnimation {
        overlay.hover.path = CGPath(
          ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r), transform: nil)
        overlay.hover.isHidden = false
      }
    default:
      pencilHovering = false
      noAnimation { overlay.hover.isHidden = true }
    }
  }
}

@_cdecl("init_plugin_ink")
public func initPlugin() -> Plugin {
  return InkPlugin()
}
