import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:occuhealth_mobile/models/catalog_item_model.dart';
import 'package:occuhealth_mobile/providers/auth_provider.dart';
import 'package:occuhealth_mobile/providers/new_booking_provider.dart';
import 'package:occuhealth_mobile/screens/booking/new_booking_screen.dart';
import 'package:occuhealth_mobile/utils/barcode_rules.dart';
import 'package:occuhealth_mobile/widgets/tube_barcode_scanner.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

CatalogItemModel _test(String id, String name, String sampleType) => CatalogItemModel(
      id: id,
      name: name,
      price: 100,
      sampleType: sampleType,
      shortName: name,
      collection: 'testSchema',
      typeLabel: 'Test',
    );

/// A booking with a Serum tube and an EDTA tube.
NewBookingProvider _twoTubeBooking() {
  final prov = NewBookingProvider()
    ..debugLoadData(catalog: [_test('t1', 'LIPID PROFILE', 'Serum'), _test('t2', 'CBC', 'EDTA')]);
  prov.toggleSelectItem(_test('t1', 'LIPID PROFILE', 'Serum'));
  prov.toggleSelectItem(_test('t2', 'CBC', 'EDTA'));
  return prov;
}

String _barcodeOf(NewBookingProvider prov, String sampleType) =>
    prov.sampleVials.firstWhere((v) => v.sampleType == sampleType).barcodeId;

Map<String, dynamic> _rowOf(NewBookingProvider prov, String sampleType) =>
    prov.buildTableData().firstWhere((r) => r['typeOfSample'] == sampleType);

void main() {
  group('BarcodeRules', () {
    test('normalize drops control characters and outer spaces', () {
      expect(BarcodeRules.normalize('  LAB001\r\n'), 'LAB001');
      expect(BarcodeRules.normalize('\u001dLAB\u001d001'), 'LAB001');
      expect(BarcodeRules.normalize(null), '');
    });

    test('formatError rejects empty, spaced and over-long codes', () {
      expect(BarcodeRules.formatError('LAB001'), isNull);
      expect(BarcodeRules.formatError(''), isNotNull);
      expect(BarcodeRules.formatError('LAB 001'), isNotNull);
      expect(BarcodeRules.formatError('X' * (BarcodeRules.maxLength + 1)), isNotNull);
      expect(BarcodeRules.formatError('X' * BarcodeRules.maxLength), isNull);
    });
  });

  group('NewBookingProvider scanning', () {
    test('a scan replaces the auto barcode of that tube only, as Barcode and Confirm Barcode', () {
      final prov = _twoTubeBooking();
      final autoSerum = _barcodeOf(prov, 'Serum');
      final autoEdta = _barcodeOf(prov, 'EDTA');
      expect(autoSerum, startsWith('OH'));

      expect(prov.applyScannedBarcode('Serum', ' SER-001\n'), isTrue);

      expect(_barcodeOf(prov, 'Serum'), 'SER-001');
      expect(_barcodeOf(prov, 'EDTA'), autoEdta);
      expect(prov.isBarcodeScanned('Serum'), isTrue);
      expect(prov.isBarcodeEdited('Serum'), isTrue);
      expect(prov.isBarcodeScanned('EDTA'), isFalse);

      final serum = _rowOf(prov, 'Serum');
      expect(serum['barcodeId'], 'SER-001');
      expect(serum['confirmBarcodeId'], 'SER-001');
      final edta = _rowOf(prov, 'EDTA');
      expect(edta['barcodeId'], autoEdta);
      expect(edta['confirmBarcodeId'], autoEdta);
      expect(prov.hasBarcodeErrors, isFalse);
    });

    test('every row always carries both barcodes, equal and non-empty', () {
      final prov = _twoTubeBooking()..applyScannedBarcode('EDTA', 'ED-9');
      for (final row in prov.buildTableData()) {
        expect(row['barcodeId'], isNotEmpty);
        expect(row['confirmBarcodeId'], row['barcodeId']);
      }
    });

    test('a barcode already on another tube is refused (any case) and nothing changes', () {
      final prov = _twoTubeBooking()..applyScannedBarcode('Serum', 'TUBE-1');
      final edtaBefore = _barcodeOf(prov, 'EDTA');

      expect(prov.scanConflictFor('EDTA', 'tube-1'), 'Already used for the Serum tube');
      expect(prov.applyScannedBarcode('EDTA', 'tube-1'), isFalse);
      expect(_barcodeOf(prov, 'EDTA'), edtaBefore);
      expect(prov.isBarcodeScanned('EDTA'), isFalse);

      // Rescanning the same tube with its own barcode is fine.
      expect(prov.scanConflictFor('Serum', 'TUBE-1'), isNull);
    });

    test('invalid codes are refused', () {
      final prov = _twoTubeBooking();
      expect(prov.applyScannedBarcode('Serum', 'HAS SPACE'), isFalse);
      expect(prov.applyScannedBarcode('Serum', 'X' * 41), isFalse);
      expect(prov.applyScannedBarcode('Serum', '\r\n'), isFalse);
      expect(prov.isBarcodeScanned('Serum'), isFalse);
    });

    test('only tubes still in the booking block a barcode', () {
      final prov = _twoTubeBooking()..applyScannedBarcode('EDTA', 'OLD-EDTA');
      prov.removeItem(_test('t2', 'CBC', 'EDTA'));
      expect(prov.scanConflictFor('Serum', 'OLD-EDTA'), isNull);
    });

    test('typing over a scan, regenerating and resetting clear the scanned state', () {
      final prov = _twoTubeBooking()..applyScannedBarcode('Serum', 'S1');
      prov.setVialBarcode('Serum', 'S1X');
      expect(prov.isBarcodeScanned('Serum'), isFalse);
      expect(prov.isBarcodeEdited('Serum'), isTrue);

      prov.applyScannedBarcode('Serum', 'S2');
      prov.regenerateVialBarcode('Serum');
      expect(prov.isBarcodeScanned('Serum'), isFalse);
      expect(prov.isBarcodeEdited('Serum'), isFalse);

      prov.applyScannedBarcode('EDTA', 'E1');
      prov.resetForm();
      expect(prov.isBarcodeScanned('EDTA'), isFalse);
    });
  });

  group('Tubes of the same sample type', () {
    // As sent by the server: a panel's sample types are a list, a test's are text.
    final thyroid = CatalogItemModel.fromPanelJson({
      'panelId': 'p1',
      'panelName': 'THYROID PROFILE -3 (T3 T4 TSH)',
      'sampleType': ['SERUM'],
    });
    final vitaminD = CatalogItemModel.fromTestJson({
      'testId': 't1',
      'testName': '25 OH VITAMIN D 3 TOTAL',
      'sampleType': 'SERUM',
    });

    test('a panel and a test that both need serum share one tube and one barcode', () {
      final prov = NewBookingProvider()
        ..toggleSelectItem(thyroid)
        ..toggleSelectItem(vitaminD);
      final vial = prov.sampleVials.single;
      expect(vial.sampleType, 'SERUM');
      expect(vial.ids.map((i) => i['id']), ['p1', 't1']);

      prov.setVialBarcode('SERUM', 'OH165250');
      expect(prov.hasBarcodeErrors, isFalse);
      expect(prov.buildTableData().single['barcodeId'], 'OH165250');
    });

    test('spelling differences do not split a tube, and its barcode survives removing a test', () {
      final prov = NewBookingProvider()
        ..toggleSelectItem(thyroid)
        ..toggleSelectItem(_test('t2', 'LIPID PROFILE', ' Serum '))
        ..setVialBarcode('SERUM', 'OH1');
      expect(prov.sampleVials, hasLength(1));
      prov.removeItem(thyroid);
      expect(prov.sampleVials.single.barcodeId, 'OH1');
    });

    test('different sample types still need their own barcode', () {
      final panel = CatalogItemModel.fromPanelJson({
        'panelId': 'p2',
        'panelName': 'DIABETES',
        'sampleType': ['SERUM', 'EDTA'],
      });
      final prov = NewBookingProvider()..toggleSelectItem(panel);
      expect(prov.sampleVials.map((v) => v.sampleType), ['SERUM', 'EDTA']);
      prov
        ..setVialBarcode('SERUM', 'SAME')
        ..setVialBarcode('EDTA', 'SAME');
      expect(prov.hasBarcodeErrors, isTrue);
    });
  });

  group('New booking screen', () {
    late NewBookingProvider prov;
    late List<List<String>> launches;
    late Future<TubeScanResult> Function(List<TubeScanTarget>, TubeBarcodeCheck, TubeBarcodeSaver) onLaunch;

    Future<TubeScanResult> fakeLauncher(
      BuildContext context, {
      required List<TubeScanTarget> targets,
      required TubeBarcodeCheck check,
      required TubeBarcodeSaver onScanned,
    }) {
      launches.add([for (final t in targets) t.sampleType]);
      return onLaunch(targets, check, onScanned);
    }

    Future<void> pumpBooking(WidgetTester tester) async {
      tester.view.physicalSize = const Size(360 * 3, 780 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      SharedPreferences.setMockInitialValues({});
      launches = [];
      prov = NewBookingProvider();

      await tester.pumpWidget(MultiProvider(
        providers: [
          ChangeNotifierProvider(create: (_) => AuthProvider()),
          ChangeNotifierProvider.value(value: prov),
        ],
        child: MaterialApp(home: NewBookingScreen(scanLauncher: fakeLauncher)),
      ));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pumpAndSettle();

      prov.debugLoadData(catalog: [_test('t1', 'LIPID PROFILE', 'Serum'), _test('t2', 'CBC', 'EDTA')]);
      prov.toggleSelectItem(_test('t1', 'LIPID PROFILE', 'Serum'));
      prov.toggleSelectItem(_test('t2', 'CBC', 'EDTA'));
      await tester.pumpAndSettle();
    }

    EditableText editableOf(WidgetTester tester, String sampleType) => tester.widget<EditableText>(
          find.descendant(of: find.byKey(ValueKey('barcode-$sampleType')), matching: find.byType(EditableText)),
        );

    Future<void> tapAndSettle(WidgetTester tester, Finder finder) async {
      await tester.ensureVisible(finder);
      await tester.pumpAndSettle();
      await tester.tap(finder);
      await tester.pumpAndSettle();
    }

    testWidgets('each tube has its own scan button that fills only that tube', (tester) async {
      await pumpBooking(tester);
      final autoEdta = _barcodeOf(prov, 'EDTA');
      onLaunch = (targets, check, save) async {
        expect(check(targets.single.sampleType, 'SER-001'), isNull);
        save(targets.single.sampleType, 'SER-001');
        return TubeScanResult(scanned: [targets.single.sampleType]);
      };

      expect(find.byTooltip('Scan Serum tube barcode'), findsOneWidget);
      expect(find.byTooltip('Scan EDTA tube barcode'), findsOneWidget);

      await tapAndSettle(tester, find.byTooltip('Scan Serum tube barcode'));

      expect(launches, [
        ['Serum'],
      ]);
      expect(editableOf(tester, 'Serum').controller.text, 'SER-001');
      expect(editableOf(tester, 'EDTA').controller.text, autoEdta);
      expect(find.text('Scanned · saved as Barcode & Confirm Barcode'), findsOneWidget);
      expect(_rowOf(prov, 'Serum')['confirmBarcodeId'], 'SER-001');

      // "Scan all" now only walks the tube that still has no scanned barcode.
      await tapAndSettle(tester, find.text('Scan remaining 1 tube'));
      expect(launches.last, ['EDTA']);
      expect(tester.takeException(), isNull);
    });

    testWidgets('scan all walks every tube in order and refuses a repeated barcode', (tester) async {
      await pumpBooking(tester);
      final autoEdta = _barcodeOf(prov, 'EDTA');
      final problems = <String?>[];
      onLaunch = (targets, check, save) async {
        final scanned = <String>[];
        for (final t in targets) {
          final problem = check(t.sampleType, 'SAME-1');
          problems.add(problem);
          if (problem == null && save(t.sampleType, 'SAME-1')) scanned.add(t.sampleType);
        }
        return TubeScanResult(scanned: scanned);
      };

      await tapAndSettle(tester, find.text('Scan all 2 tubes one by one'));

      expect(launches.single, ['Serum', 'EDTA']);
      expect(problems, [null, 'Already used for the Serum tube']);
      expect(_barcodeOf(prov, 'Serum'), 'SAME-1');
      expect(_barcodeOf(prov, 'EDTA'), autoEdta);
      expect(find.text('1 of 2 tube barcodes scanned'), findsOneWidget);
    });

    testWidgets('"Type instead" focuses that tube with its barcode selected', (tester) async {
      await pumpBooking(tester);
      onLaunch = (targets, check, save) async => const TubeScanResult(manualEntryFor: 'EDTA');

      await tapAndSettle(tester, find.byTooltip('Scan EDTA tube barcode'));

      final edta = editableOf(tester, 'EDTA');
      expect(edta.focusNode.hasFocus, isTrue);
      expect(edta.controller.selection, TextSelection(baseOffset: 0, extentOffset: edta.controller.text.length));
    });

    testWidgets('auto barcodes are selected on focus and Enter moves to the next tube', (tester) async {
      await pumpBooking(tester);

      await tapAndSettle(tester, find.byKey(const ValueKey('barcode-Serum')).first);
      final serum = editableOf(tester, 'Serum');
      expect(serum.focusNode.hasFocus, isTrue);
      expect(serum.controller.selection.start, 0);
      expect(serum.controller.selection.end, serum.controller.text.length);

      // A hardware scanner ends with Enter: focus jumps to the next tube, not a button.
      await tester.testTextInput.receiveAction(TextInputAction.next);
      await tester.pumpAndSettle();
      final edta = editableOf(tester, 'EDTA');
      expect(edta.focusNode.hasFocus, isTrue);
      expect(edta.controller.selection.end, edta.controller.text.length);
      expect(edta.controller.selection.start, 0);

      // Last tube: Enter just closes the keyboard.
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(edta.focusNode.hasFocus, isFalse);
    });
  });

  group('Scanner screen', () {
    late _FakeScannerPlatform platform;
    late MobileScannerPlatform originalPlatform;
    late List<String> saved;
    late Map<String, String> owners; // barcode -> tube, as the booking would hold them
    TubeScanResult? result;

    setUp(() {
      originalPlatform = MobileScannerPlatform.instance;
      platform = _FakeScannerPlatform();
      MobileScannerPlatform.instance = platform;
      saved = [];
      owners = {};
      result = null;
    });

    tearDown(() {
      MobileScannerPlatform.instance = originalPlatform;
      MobileScannerController.resetPlatformSessionOwner();
    });

    String? check(String sampleType, String barcode) {
      final owner = owners[barcode];
      return owner != null && owner != sampleType ? 'Already used for the $owner tube' : null;
    }

    bool save(String sampleType, String barcode) {
      saved.add('$sampleType=$barcode');
      owners[barcode] = sampleType;
      return true;
    }

    Future<void> openScanner(WidgetTester tester, List<String> tubes) async {
      tester.view.physicalSize = const Size(360 * 3, 780 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: Center(
              child: ElevatedButton(
                onPressed: () async {
                  result = await showTubeBarcodeScanner(
                    context,
                    targets: [for (final t in tubes) TubeScanTarget(sampleType: t)],
                    check: check,
                    onScanned: save,
                  );
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ));
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(platform.started, isTrue);
    }

    Future<void> emit(WidgetTester tester, List<Barcode> barcodes) async {
      platform.emit(barcodes);
      // Delivery passes two stream hops; the second frame shows the result.
      await tester.pump();
      await tester.pump();
    }

    Barcode code128(String value) => Barcode(rawValue: value, format: BarcodeFormat.code128);

    String targetText(WidgetTester tester) => tester.widget<Text>(find.byKey(const ValueKey('scan-target'))).data!;

    testWidgets('a single good read saves to the named tube and closes', (tester) async {
      await openScanner(tester, ['Serum']);
      expect(targetText(tester), 'Serum tube');

      await emit(tester, [code128('LAB001')]);
      expect(saved, ['Serum=LAB001']);
      expect(find.text('LAB001 saved to Serum'), findsOneWidget);

      // Further frames are ignored while the success is shown.
      await emit(tester, [code128('LAB002')]);
      expect(saved, ['Serum=LAB001']);

      await tester.pumpAndSettle(const Duration(milliseconds: 300));
      expect(find.byType(TubeBarcodeScannerScreen), findsNothing);
      expect(result!.scanned, ['Serum']);
      expect(platform.disposed, isTrue);
    });

    testWidgets('closing right after a scan pops only the scanner, never the booking screen', (tester) async {
      await openScanner(tester, ['Serum']);
      await emit(tester, [code128('LAB001')]);
      expect(saved, ['Serum=LAB001']);

      // Close before the auto-close timer fires; frames during the exit fade are ignored.
      await tester.tap(find.byTooltip('Close scanner'));
      await tester.pump();
      await emit(tester, [code128('LATE01')]);
      await tester.pumpAndSettle(const Duration(milliseconds: 500));

      expect(find.byType(TubeBarcodeScannerScreen), findsNothing);
      expect(find.text('open'), findsOneWidget);
      expect(saved, ['Serum=LAB001']);
      expect(result!.scanned, ['Serum']);
    });

    testWidgets('two different barcodes in the box are never guessed', (tester) async {
      await openScanner(tester, ['Serum']);
      await emit(tester, [code128('AAA111'), code128('BBB222')]);
      expect(saved, isEmpty);
      expect(find.textContaining('2 barcodes in the box'), findsOneWidget);

      // The same value read twice (1D + 2D code on one label) is one barcode.
      await emit(tester, [code128('AAA111'), const Barcode(rawValue: 'AAA111', format: BarcodeFormat.qrCode)]);
      expect(saved, ['Serum=AAA111']);
      await tester.pumpAndSettle(const Duration(milliseconds: 300));
    });

    testWidgets('codes without a check digit must be read twice', (tester) async {
      await openScanner(tester, ['Serum']);
      const code39 = Barcode(rawValue: 'C39ABC', format: BarcodeFormat.code39);
      await emit(tester, [code39]);
      expect(saved, isEmpty);
      await emit(tester, [code39]);
      expect(saved, ['Serum=C39ABC']);
      await tester.pumpAndSettle(const Duration(milliseconds: 300));
    });

    testWidgets('a conflicting or invalid code shows why and keeps scanning', (tester) async {
      owners['TAKEN'] = 'EDTA';
      await openScanner(tester, ['Serum']);

      await emit(tester, [code128('TAKEN')]);
      expect(saved, isEmpty);
      expect(find.text('Already used for the EDTA tube'), findsOneWidget);

      await emit(tester, [code128('X' * 41)]);
      expect(saved, isEmpty);
      expect(find.textContaining('too long'), findsOneWidget);

      await emit(tester, [code128('FREE01')]);
      expect(saved, ['Serum=FREE01']);
      await tester.pumpAndSettle(const Duration(milliseconds: 300));
    });

    testWidgets('scan all: tubes in order; the previous tube still in view is not reused', (tester) async {
      await openScanner(tester, ['Serum', 'EDTA', 'Urine']);
      expect(find.text('SCAN BARCODE FOR · TUBE 1 OF 3'), findsOneWidget);

      await emit(tester, [code128('S-1')]);
      expect(saved, ['Serum=S-1']);
      await tester.pump(const Duration(milliseconds: 700));
      expect(targetText(tester), 'EDTA tube');

      // Serum's label is still in front of the camera: silently ignored.
      await emit(tester, [code128('S-1')]);
      expect(saved, ['Serum=S-1']);
      expect(find.textContaining('Already used'), findsNothing);

      await emit(tester, [code128('E-1')]);
      expect(saved, ['Serum=S-1', 'EDTA=E-1']);
      await tester.pump(const Duration(milliseconds: 700));

      // Skip the urine tube: closes and keeps the two scans.
      expect(targetText(tester), 'Urine tube');
      await tester.tap(find.text('Finish'));
      await tester.pumpAndSettle();
      expect(result!.scanned, ['Serum', 'EDTA']);
      expect(result!.manualEntryFor, isNull);
    });

    testWidgets('camera permission denied explains what to do and offers typing', (tester) async {
      platform.startError = const MobileScannerException(errorCode: MobileScannerErrorCode.permissionDenied);
      await openScanner(tester, ['Serum']);

      expect(find.text('Camera permission needed'), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      await tester.tap(find.text('Type instead'));
      await tester.pumpAndSettle();
      expect(result!.manualEntryFor, 'Serum');
      expect(tester.takeException(), isNull);
    });

    testWidgets('skip moves on; "Type instead" closes for that tube', (tester) async {
      await openScanner(tester, ['Serum', 'EDTA']);
      await tester.tap(find.text('Skip tube'));
      await tester.pump();
      expect(targetText(tester), 'EDTA tube');

      await tester.tap(find.text('Type instead'));
      await tester.pumpAndSettle();
      expect(result!.manualEntryFor, 'EDTA');
      expect(result!.scanned, isEmpty);
    });
  });
}

/// Stands in for the camera: starts instantly and emits whatever a test sends.
class _FakeScannerPlatform extends MobileScannerPlatform {
  final _barcodes = StreamController<BarcodeCapture?>.broadcast();
  bool started = false;
  bool disposed = false;
  MobileScannerException? startError;

  void emit(List<Barcode> barcodes) => _barcodes.add(BarcodeCapture(barcodes: barcodes));

  @override
  Stream<BarcodeCapture?> get barcodesStream => _barcodes.stream;

  @override
  Stream<TorchState> get torchStateStream => const Stream.empty();

  @override
  Stream<double> get zoomScaleStateStream => const Stream.empty();

  @override
  Future<MobileScannerViewAttributes> start(StartOptions startOptions) async {
    started = true;
    final error = startError;
    if (error != null) throw error;
    return const MobileScannerViewAttributes(
      cameraDirection: CameraFacing.back,
      currentTorchMode: TorchState.off,
      size: Size(720, 1280),
    );
  }

  @override
  Widget buildCameraView() => const ColoredBox(color: Colors.black);

  @override
  Future<void> stop() async {}

  @override
  Future<void> pause() async {}

  @override
  Future<void> dispose() async => disposed = true;

  @override
  Future<void> updateScanWindow(Rect? window) async {}

  @override
  Future<void> resetZoomScale() async {}

  @override
  Future<void> setFocusPoint(Offset position) async {}

  @override
  Future<void> toggleTorch() async {}
}
