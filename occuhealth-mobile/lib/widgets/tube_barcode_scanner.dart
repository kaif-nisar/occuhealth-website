import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../theme/app_colors.dart';
import '../utils/barcode_rules.dart';

/// One sample tube the scanner fills.
class TubeScanTarget {
  final String sampleType;

  /// Shown under the tube name (e.g. its tests) so staff pick the right tube.
  final String detail;

  const TubeScanTarget({required this.sampleType, this.detail = ''});
}

/// Why [barcode] cannot go on [sampleType]'s tube, or null when it can.
typedef TubeBarcodeCheck = String? Function(String sampleType, String barcode);

/// Saves [barcode] on [sampleType]'s tube; false when it was refused. Called
/// for every accepted scan while the scanner is still open, so tubes already
/// scanned keep their barcode even if the user closes the scanner mid-way.
typedef TubeBarcodeSaver = bool Function(String sampleType, String barcode);

/// What happened while the scanner was open.
class TubeScanResult {
  /// Sample types that received a scanned barcode, in scan order.
  final List<String> scanned;

  /// The tube the user chose to type by hand instead ("Type instead"), if any.
  final String? manualEntryFor;

  const TubeScanResult({this.scanned = const [], this.manualEntryFor});
}

typedef TubeScanLauncher = Future<TubeScanResult> Function(
  BuildContext context, {
  required List<TubeScanTarget> targets,
  required TubeBarcodeCheck check,
  required TubeBarcodeSaver onScanned,
});

/// Camera scanning is offered in the Android / iOS app.
bool get isCameraScanSupported =>
    !kIsWeb && (defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS);

/// Opens the camera scanner for [targets], one tube after another.
Future<TubeScanResult> showTubeBarcodeScanner(
  BuildContext context, {
  required List<TubeScanTarget> targets,
  required TubeBarcodeCheck check,
  required TubeBarcodeSaver onScanned,
}) async {
  assert(targets.isNotEmpty);
  final scanned = <String>[];
  final manualEntryFor = await Navigator.of(context).push<String>(
    PageRouteBuilder<String>(
      // The camera starts in initState, so a short fade costs no scan time.
      transitionDuration: const Duration(milliseconds: 140),
      reverseTransitionDuration: const Duration(milliseconds: 110),
      pageBuilder: (context, animation, secondaryAnimation) => TubeBarcodeScannerScreen(
        targets: targets,
        check: check,
        onScanned: (sampleType, barcode) {
          final saved = onScanned(sampleType, barcode);
          if (saved) scanned.add(sampleType);
          return saved;
        },
      ),
      transitionsBuilder: (context, animation, secondaryAnimation, child) =>
          FadeTransition(opacity: animation, child: child),
    ),
  );
  return TubeScanResult(scanned: scanned, manualEntryFor: manualEntryFor);
}

/// Full-screen scanner. Each target is scanned in turn; the tube being filled
/// is always named on screen so a barcode never lands on the wrong tube.
/// Pops with a sample type when the user picks "Type instead".
class TubeBarcodeScannerScreen extends StatefulWidget {
  final List<TubeScanTarget> targets;
  final TubeBarcodeCheck check;
  final TubeBarcodeSaver onScanned;

  const TubeBarcodeScannerScreen({
    super.key,
    required this.targets,
    required this.check,
    required this.onScanned,
  });

  @override
  State<TubeBarcodeScannerScreen> createState() => _TubeBarcodeScannerScreenState();
}

class _TubeBarcodeScannerScreenState extends State<TubeBarcodeScannerScreen> with WidgetsBindingObserver {
  // Symbologies used on sample tubes and lab requisitions.
  static const _formats = [
    BarcodeFormat.code128,
    BarcodeFormat.code39,
    BarcodeFormat.code93,
    BarcodeFormat.codabar,
    BarcodeFormat.itf14, // All Interleaved 2 of 5 on Android, not only ITF-14.
    BarcodeFormat.ean13,
    BarcodeFormat.ean8,
    BarcodeFormat.upcA,
    BarcodeFormat.upcE,
    BarcodeFormat.qrCode,
    BarcodeFormat.dataMatrix,
    BarcodeFormat.pdf417,
  ];

  // No mandatory check digit: a partial read can look valid, so these must be
  // read the same in two frames (tens of milliseconds) before being accepted.
  static const _unverifiedFormats = {
    BarcodeFormat.code39,
    BarcodeFormat.codabar,
    BarcodeFormat.itf14,
    BarcodeFormat.itf2of5,
    BarcodeFormat.unknown,
  };

  late final MobileScannerController _controller = MobileScannerController(
    // Every frame is analysed; the scanner closes on the first good read.
    detectionSpeed: DetectionSpeed.unrestricted,
    formats: _formats,
    // Sharp enough for small tube labels, lighter than the 1080p default.
    cameraResolution: const Size(1280, 720),
    autoZoom: true,
  );

  int _index = 0;
  final Set<String> _done = {};

  // While a success is shown, frames are ignored.
  bool _locked = false;
  String? _savedValue;

  String? _message;
  bool _messageIsError = true;
  Timer? _messageTimer;
  Timer? _advanceTimer;

  String? _pendingValue;
  DateTime _pendingAt = DateTime(0);

  // The barcode just saved for the previous tube is ignored for a moment while
  // the user swaps tubes, instead of flashing "already used".
  String? _ignoreValue;
  DateTime _ignoreUntil = DateTime(0);

  TubeScanTarget get _target => widget.targets[_index];
  bool get _isLast => _index >= widget.targets.length - 1;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Before permission is granted the system dialog itself makes the app
    // inactive; the camera must not be restarted around it.
    if (!_controller.value.hasCameraPermission) return;
    switch (state) {
      case AppLifecycleState.resumed:
        if (!_controller.value.isStarting && !_controller.value.isRunning) {
          unawaited(_controller.start().catchError((Object _) {}));
        }
      case AppLifecycleState.inactive:
        unawaited(_controller.stop().catchError((Object _) {}));
      case AppLifecycleState.detached:
      case AppLifecycleState.hidden:
      case AppLifecycleState.paused:
        return;
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _messageTimer?.cancel();
    _advanceTimer?.cancel();
    super.dispose();
    unawaited(_controller.dispose());
  }

  /// Whether this scanner is still the visible route. False as soon as it is
  /// popped (close, back gesture, "Type instead"), even during the exit fade.
  bool get _isActive => mounted && (ModalRoute.isCurrentOf(context) ?? false);

  /// The only way this screen closes itself, so a pending timer can never pop
  /// the booking screen underneath after the user already left.
  void _close([String? manualEntryFor]) {
    if (!_isActive) return;
    _advanceTimer?.cancel();
    Navigator.of(context).pop(manualEntryFor);
  }

  void _onDetect(BarcodeCapture capture) {
    if (_locked || !_isActive) return;

    final formatOf = <String, BarcodeFormat>{};
    for (final barcode in capture.barcodes) {
      final value = BarcodeRules.normalize(barcode.rawValue);
      if (value.isNotEmpty) formatOf.putIfAbsent(value, () => barcode.format);
    }
    if (formatOf.isEmpty) return;

    final readable = formatOf.keys.where((v) => BarcodeRules.formatError(v) == null).toList();
    if (readable.isEmpty) {
      _showMessage(BarcodeRules.formatError(formatOf.keys.first)!);
      return;
    }
    if (readable.length > 1) {
      // Two labels inside the box: never guess which tube is meant.
      _pendingValue = null;
      _showMessage('${readable.length} barcodes in the box. Keep only the ${_target.sampleType} tube inside',
          error: false);
      return;
    }

    final value = readable.single;
    final now = DateTime.now();
    if (value == _ignoreValue && now.isBefore(_ignoreUntil)) return;

    if (_unverifiedFormats.contains(formatOf[value])) {
      final confirmed = value == _pendingValue && now.difference(_pendingAt) < const Duration(milliseconds: 800);
      if (!confirmed) {
        _pendingValue = value;
        _pendingAt = now;
        return;
      }
    }
    _pendingValue = null;

    final problem = widget.check(_target.sampleType, value);
    if (problem != null) {
      _showMessage(problem);
      return;
    }
    _accept(value);
  }

  void _accept(String value) {
    final target = _target;
    if (!widget.onScanned(target.sampleType, value)) {
      _showMessage('This barcode could not be saved. Try again');
      return;
    }
    _locked = true;
    _haptic(HapticFeedback.mediumImpact);
    _messageTimer?.cancel();
    setState(() {
      _done.add(target.sampleType);
      _savedValue = value;
      _message = null;
    });

    if (_isLast) {
      _advanceTimer = Timer(const Duration(milliseconds: 260), _close);
      return;
    }
    _advanceTimer = Timer(const Duration(milliseconds: 650), () {
      if (!_isActive) return;
      _ignoreValue = value;
      _ignoreUntil = DateTime.now().add(const Duration(milliseconds: 1500));
      unawaited(_controller.resetZoomScale().catchError((Object _) {}));
      setState(() {
        _index++;
        _savedValue = null;
        _locked = false;
      });
    });
  }

  void _showMessage(String text, {bool error = true}) {
    _messageTimer?.cancel();
    _messageTimer = Timer(const Duration(milliseconds: 1800), () {
      if (mounted) setState(() => _message = null);
    });
    if (_message == text) return; // Already on screen; just keep it up.
    if (error) _haptic(HapticFeedback.vibrate);
    setState(() {
      _message = text;
      _messageIsError = error;
    });
  }

  /// Haptics are best-effort (some devices have no vibrator).
  static void _haptic(Future<void> Function() feedback) => unawaited(feedback().catchError((Object _) {}));

  void _skip() {
    if (_locked) return;
    if (_isLast) {
      _close();
      return;
    }
    _messageTimer?.cancel();
    setState(() {
      _index++;
      _message = null;
      _pendingValue = null;
    });
  }

  void _typeInstead() => _close(_target.sampleType);

  Future<void> _retryCamera() async {
    if (_controller.value.isStarting) return;
    try {
      await _controller.start();
    } catch (_) {
      // The controller state carries the error, which the error view shows.
    }
  }

  static Rect _scanWindowFor(Size size) {
    final width = math.min(size.width * 0.84, 440.0);
    return Rect.fromCenter(
      center: Offset(size.width / 2, size.height * 0.45),
      width: width,
      height: width * 0.58,
    );
  }

  @override
  Widget build(BuildContext context) {
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light,
      child: Scaffold(
        backgroundColor: Colors.black,
        body: LayoutBuilder(
          builder: (context, constraints) {
            final window = _scanWindowFor(constraints.biggest);
            return Stack(
              children: [
                Positioned.fill(
                  child: MobileScanner(
                    controller: _controller,
                    onDetect: _onDetect,
                    scanWindow: window,
                    tapToFocus: true,
                    placeholderBuilder: (_) => const ColoredBox(color: Colors.black),
                    errorBuilder: _buildCameraError,
                  ),
                ),
                Positioned.fill(
                  child: ValueListenableBuilder<MobileScannerState>(
                    valueListenable: _controller,
                    builder: (context, state, _) => _buildOverlay(state, window),
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _buildOverlay(MobileScannerState state, Rect window) {
    final hasError = state.error != null;
    final saved = _savedValue != null;
    return Stack(
      children: [
        if (!hasError)
          Positioned.fill(
            child: IgnorePointer(
              child: CustomPaint(
                painter: _ScanFramePainter(
                  window: window,
                  color: saved ? AppColors.success : Colors.white,
                  saved: saved,
                ),
              ),
            ),
          ),
        Positioned(
          top: 0,
          left: 0,
          right: 0,
          child: SafeArea(bottom: false, child: _buildHeader(state)),
        ),
        if (!hasError) ...[
          Positioned(
            left: 20,
            right: 20,
            top: window.bottom + 18,
            child: Center(child: _buildStatus()),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: SafeArea(top: false, child: _buildBottomBar()),
          ),
        ],
      ],
    );
  }

  Widget _buildHeader(MobileScannerState state) {
    final total = widget.targets.length;
    final torchOn = state.torchState == TorchState.on;
    final showTorch = state.isRunning && state.torchState != TorchState.unavailable;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 4, 4, 0),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              IconButton(
                tooltip: 'Close scanner',
                onPressed: _close,
                icon: const Icon(Icons.close_rounded, color: Colors.white, size: 26),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        total > 1 ? 'SCAN BARCODE FOR · TUBE ${_index + 1} OF $total' : 'SCAN BARCODE FOR',
                        style: const TextStyle(
                          color: Colors.white70,
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.8,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        '${_target.sampleType} tube',
                        key: const ValueKey('scan-target'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(color: Colors.white, fontSize: 22, fontWeight: FontWeight.w800),
                      ),
                      if (_target.detail.isNotEmpty)
                        Text(
                          _target.detail,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(color: Colors.white60, fontSize: 12),
                        ),
                    ],
                  ),
                ),
              ),
              if (showTorch)
                IconButton(
                  tooltip: torchOn ? 'Turn flashlight off' : 'Turn flashlight on',
                  onPressed: () => unawaited(_controller.toggleTorch().catchError((Object _) {})),
                  icon: Icon(
                    torchOn ? Icons.flash_on_rounded : Icons.flash_off_rounded,
                    color: torchOn ? AppColors.warning : Colors.white,
                    size: 26,
                  ),
                )
              else
                const SizedBox(width: 48),
            ],
          ),
          if (total > 1)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 0),
              child: Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (var i = 0; i < total; i++) _progressChip(widget.targets[i].sampleType, i),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _progressChip(String sampleType, int i) {
    final done = _done.contains(sampleType);
    final current = i == _index;
    final color = done ? AppColors.success : (current ? Colors.white : Colors.white24);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
      decoration: BoxDecoration(
        color: done ? AppColors.success.withValues(alpha: 0.25) : (current ? Colors.white : Colors.transparent),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color, width: 1.2),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (done) ...[
            const Icon(Icons.check_rounded, size: 13, color: Colors.white),
            const SizedBox(width: 3),
          ],
          Text(
            sampleType,
            style: TextStyle(
              fontSize: 11.5,
              fontWeight: FontWeight.w700,
              color: current && !done ? AppColors.textPrimary : Colors.white,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildStatus() {
    final Widget pill;
    if (_savedValue != null) {
      pill = _pill(
        key: ValueKey('saved-$_savedValue'),
        icon: Icons.check_circle_rounded,
        color: AppColors.success,
        text: '$_savedValue saved to ${_target.sampleType}',
      );
    } else if (_message != null) {
      pill = _pill(
        key: ValueKey('msg-$_message'),
        icon: _messageIsError ? Icons.error_rounded : Icons.info_rounded,
        color: _messageIsError ? AppColors.danger : AppColors.warning,
        text: _message!,
      );
    } else {
      pill = _pill(
        key: const ValueKey('hint'),
        icon: Icons.center_focus_weak_rounded,
        color: Colors.black54,
        text: 'Fit the ${_target.sampleType} tube barcode inside the box',
      );
    }
    return Semantics(
      liveRegion: true,
      child: AnimatedSwitcher(duration: const Duration(milliseconds: 150), child: pill),
    );
  }

  Widget _pill({required Key key, required IconData icon, required Color color, required String text}) {
    return Container(
      key: key,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
      decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(22)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, color: Colors.white, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              text,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBottomBar() {
    final multi = widget.targets.length > 1;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 16, 12),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Flexible(
            child: TextButton.icon(
              onPressed: _typeInstead,
              style: TextButton.styleFrom(foregroundColor: Colors.white),
              icon: const Icon(Icons.keyboard_alt_outlined),
              label: const Text(
                'Type instead',
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontWeight: FontWeight.w700),
              ),
            ),
          ),
          if (multi) ...[
            const SizedBox(width: 12),
            Flexible(
              child: FilledButton(
                onPressed: _locked ? null : _skip,
                style: FilledButton.styleFrom(
                  backgroundColor: Colors.white,
                  foregroundColor: AppColors.textPrimary,
                ),
                child: Text(
                  _isLast ? 'Finish' : 'Skip tube',
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildCameraError(BuildContext context, MobileScannerException error) {
    final (IconData icon, String title, String body) = switch (error.errorCode) {
      MobileScannerErrorCode.permissionDenied => (
          Icons.no_photography_outlined,
          'Camera permission needed',
          'Allow camera access for OccuHealth in Settings › Apps › OccuHealth › Permissions, '
              'then tap Try again. You can also type the barcode.',
        ),
      MobileScannerErrorCode.unsupported => (
          Icons.videocam_off_outlined,
          'Camera not available',
          'This device cannot scan with its camera. Type the barcode instead.',
        ),
      _ => (
          Icons.videocam_off_outlined,
          'Camera could not start',
          'Close other apps that may be using the camera, then try again.',
        ),
    };
    return ColoredBox(
      color: Colors.black,
      child: Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 44, color: Colors.white70),
              const SizedBox(height: 14),
              Text(
                title,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white, fontSize: 17, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 8),
              Text(
                body,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white70, fontSize: 13, height: 1.4),
              ),
              const SizedBox(height: 20),
              Wrap(
                alignment: WrapAlignment.center,
                spacing: 12,
                runSpacing: 8,
                children: [
                  OutlinedButton(
                    onPressed: _typeInstead,
                    style: OutlinedButton.styleFrom(
                      foregroundColor: Colors.white,
                      side: const BorderSide(color: Colors.white54),
                    ),
                    child: const Text('Type instead'),
                  ),
                  if (error.errorCode != MobileScannerErrorCode.unsupported)
                    FilledButton(onPressed: _retryCamera, child: const Text('Try again')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Dims everything outside the scan box and draws its corners.
class _ScanFramePainter extends CustomPainter {
  final Rect window;
  final Color color;
  final bool saved;

  const _ScanFramePainter({required this.window, required this.color, required this.saved});

  @override
  void paint(Canvas canvas, Size size) {
    const radius = 18.0;
    final box = RRect.fromRectAndRadius(window, const Radius.circular(radius));

    canvas.drawPath(
      Path()
        ..fillType = PathFillType.evenOdd
        ..addRect(Offset.zero & size)
        ..addRRect(box),
      Paint()..color = Colors.black.withValues(alpha: 0.55),
    );

    if (saved) {
      canvas.drawRRect(box, Paint()..color = color.withValues(alpha: 0.22));
    } else {
      // Aim line for 1D barcodes.
      final y = window.center.dy;
      canvas.drawLine(
        Offset(window.left + 18, y),
        Offset(window.right - 18, y),
        Paint()
          ..color = AppColors.danger.withValues(alpha: 0.75)
          ..strokeWidth = 2,
      );
    }

    canvas.drawRRect(
      box,
      Paint()
        ..color = color.withValues(alpha: 0.35)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.2,
    );

    const len = 30.0;
    const arc = Radius.circular(radius);
    final l = window.left, t = window.top, r = window.right, b = window.bottom;
    final corners = Path()
      ..moveTo(l, t + len)
      ..lineTo(l, t + radius)
      ..arcToPoint(Offset(l + radius, t), radius: arc)
      ..lineTo(l + len, t)
      ..moveTo(r - len, t)
      ..lineTo(r - radius, t)
      ..arcToPoint(Offset(r, t + radius), radius: arc)
      ..lineTo(r, t + len)
      ..moveTo(r, b - len)
      ..lineTo(r, b - radius)
      ..arcToPoint(Offset(r - radius, b), radius: arc)
      ..lineTo(r - len, b)
      ..moveTo(l + len, b)
      ..lineTo(l + radius, b)
      ..arcToPoint(Offset(l, b - radius), radius: arc)
      ..lineTo(l, b - len);
    canvas.drawPath(
      corners,
      Paint()
        ..color = color
        ..style = PaintingStyle.stroke
        ..strokeWidth = 4
        ..strokeCap = StrokeCap.round,
    );
  }

  @override
  bool shouldRepaint(_ScanFramePainter oldDelegate) =>
      oldDelegate.window != window || oldDelegate.color != color || oldDelegate.saved != saved;
}
