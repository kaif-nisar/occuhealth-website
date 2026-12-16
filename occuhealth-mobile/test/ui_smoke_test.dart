import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:occuhealth_mobile/models/catalog_item_model.dart';
import 'package:occuhealth_mobile/models/dashboard_models.dart';
import 'package:occuhealth_mobile/models/lab_model.dart';
import 'package:occuhealth_mobile/providers/auth_provider.dart';
import 'package:occuhealth_mobile/providers/dashboard_provider.dart';
import 'package:occuhealth_mobile/providers/new_booking_provider.dart';
import 'package:occuhealth_mobile/screens/auth/login_screen.dart';
import 'package:occuhealth_mobile/screens/booking/new_booking_screen.dart';
import 'package:occuhealth_mobile/screens/dashboard/dashboard_screen.dart';
import 'package:occuhealth_mobile/widgets/dashboard_widgets.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  // Small phone surface so any overflow fails the test.
  void usePhoneSurface(WidgetTester tester) {
    tester.view.physicalSize = const Size(360 * 3, 780 * 3);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
  }

  testWidgets('dashboard widgets lay out on a 360px phone and bars are tappable', (tester) async {
    usePhoneSurface(tester);
    final bars = [
      for (var i = 1; i <= 30; i++)
        TrendBar(axisLabel: '$i Nov', fullLabel: '$i Nov 2026', value: (i % 7) * 1250.0),
    ];

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          padding: const EdgeInsets.all(18),
          child: Column(
            children: [
              const Row(
                children: [
                  Expanded(
                    child: DashboardStatTile(
                      label: 'Total bookings',
                      value: '12.5K',
                      caption: '1,204 pending',
                      icon: Icons.folder_shared_rounded,
                      accent: Colors.blue,
                    ),
                  ),
                  SizedBox(width: 10),
                  Expanded(
                    child: DashboardStatTile(
                      label: 'Revenue',
                      value: '₹48.75L',
                      deltaPercent: -12,
                      deltaContext: 'vs last month',
                      icon: Icons.currency_rupee_rounded,
                      accent: Colors.green,
                    ),
                  ),
                ],
              ),
              DashboardCard(child: RevenueBarChart(bars: bars)),
              RankedBarList(
                items: const [
                  LabeledValue('COMPLETE BLOOD COUNT WITH ESR AND PERIPHERAL SMEAR', 42),
                  LabeledValue('LIPID PROFILE', 18),
                ],
                formatValue: (v) => '${v.round()} bookings',
              ),
              const TargetProgressMeter(percent: 63),
            ],
          ),
        ),
      ),
    ));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    // Latest bar is selected by default; tapping another updates the readout.
    expect(find.text('30 Nov 2026'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel(RegExp(r'^7 Nov 2026:')));
    await tester.pumpAndSettle();
    expect(find.text('7 Nov 2026'), findsOneWidget);

    // Table view exposes every value without tapping bars.
    await tester.tap(find.text('Show values'));
    await tester.pumpAndSettle();
    expect(find.text('1 Nov 2026'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('new booking: section 2 collapsed with Self / OccuHealth defaults; no tests before search',
      (tester) async {
    usePhoneSurface(tester);
    SharedPreferences.setMockInitialValues({});

    await tester.pumpWidget(MultiProvider(
      providers: [
        ChangeNotifierProvider(create: (_) => AuthProvider()),
        ChangeNotifierProvider(create: (_) => NewBookingProvider()),
      ],
      child: const MaterialApp(home: NewBookingScreen()),
    ));
    // Catalog requests fail fast in the test environment (no network); let them settle.
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    // Collapsed: summary visible, picker fields hidden.
    expect(find.text('Doctor: Self  •  Lab: OccuHealth'), findsOneWidget);
    expect(find.text('Referring Doctor'), findsNothing);

    // Expand on tap: both pickers show the defaults as their selected values.
    await tester.tap(find.text('2. Doctor & Laboratory'));
    await tester.pumpAndSettle();
    expect(find.text('Referring Doctor'), findsOneWidget);
    expect(find.text('Self'), findsOneWidget);
    expect(find.text('OccuHealth'), findsOneWidget);

    // Collapse again.
    await tester.tap(find.text('2. Doctor & Laboratory'));
    await tester.pumpAndSettle();
    expect(find.text('Referring Doctor'), findsNothing);

    // Nothing is offered to add before a search.
    expect(find.text('Tap to add to booking:'), findsNothing);

    // No category chips under the search box.
    for (final chip in ['All', 'Tests', 'Panels', 'Packages']) {
      expect(find.widgetWithText(ChoiceChip, chip), findsNothing);
    }

    // No discount / clinical notes inputs; the totals stay.
    expect(find.text('Discount (₹)'), findsNothing);
    expect(find.text('Clinical Notes / History'), findsNothing);
    expect(find.text('5. Billing Summary'), findsOneWidget);
    expect(find.text('Subtotal:'), findsOneWidget);
    expect(find.text('Discount Applied:'), findsOneWidget);
    expect(find.text('Grand Total:'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('new booking: title picker defaults to Mr. and drives the gender', (tester) async {
    usePhoneSurface(tester);
    SharedPreferences.setMockInitialValues({});
    final prov = NewBookingProvider();

    await tester.pumpWidget(MultiProvider(
      providers: [
        ChangeNotifierProvider(create: (_) => AuthProvider()),
        ChangeNotifierProvider.value(value: prov),
      ],
      child: const MaterialApp(home: NewBookingScreen()),
    ));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    expect(find.text('Mr.'), findsOneWidget);
    expect(prov.gender, 'Male');

    await tester.tap(find.text('Mr.'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Mrs.').last);
    await tester.pumpAndSettle();

    expect(prov.patientTitle, 'Mrs.');
    expect(prov.gender, 'Female');
    expect(find.text('Female'), findsOneWidget);

    await tester.enterText(find.widgetWithText(TextField, 'Enter patient full name'), 'Sunita Verma');
    await tester.pumpAndSettle();
    expect(prov.patientFullName, 'Mrs. Sunita Verma');
    expect(tester.takeException(), isNull);
  });

  testWidgets('login: glass layout fits a small phone, Remember me toggles, empty form is validated',
      (tester) async {
    usePhoneSurface(tester);
    SharedPreferences.setMockInitialValues({});

    await tester.pumpWidget(ChangeNotifierProvider(
      create: (_) => AuthProvider(),
      child: const MaterialApp(home: LoginScreen()),
    ));
    await tester.pumpAndSettle();

    expect(find.text('Welcome back'), findsOneWidget);
    expect(find.text('Remember me'), findsOneWidget);
    expect(find.byIcon(Icons.check_rounded), findsNothing);

    await tester.tap(find.text('Remember me'));
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.check_rounded), findsOneWidget);

    await tester.tap(find.text('Sign In'));
    await tester.pumpAndSettle();
    expect(find.text('Please enter username or email'), findsOneWidget);
    expect(find.text('Please enter your password'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('dashboard: the top bar shows only the logo, no duplicate brand text', (tester) async {
    usePhoneSurface(tester);
    SharedPreferences.setMockInitialValues({});

    await tester.pumpWidget(MultiProvider(
      providers: [
        ChangeNotifierProvider(create: (_) => AuthProvider()),
        ChangeNotifierProxyProvider<AuthProvider, DashboardProvider>(
          create: (_) => DashboardProvider(),
          update: (_, auth, dashboard) => (dashboard ?? DashboardProvider())..updateViewer(auth.user),
        ),
        ChangeNotifierProvider(create: (_) => NewBookingProvider()),
      ],
      child: const MaterialApp(home: DashboardScreen()),
    ));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    final appBar = find.byType(AppBar);
    expect(find.descendant(of: appBar, matching: find.byType(Image)), findsOneWidget);
    expect(find.descendant(of: appBar, matching: find.byType(Text)), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('new booking: search reveals tests, barcodes are editable and validated', (tester) async {
    usePhoneSurface(tester);
    SharedPreferences.setMockInitialValues({});
    final prov = NewBookingProvider();

    await tester.pumpWidget(MultiProvider(
      providers: [
        ChangeNotifierProvider(create: (_) => AuthProvider()),
        ChangeNotifierProvider.value(value: prov),
      ],
      child: const MaterialApp(home: NewBookingScreen()),
    ));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    prov.debugLoadData(
      catalog: [
        CatalogItemModel(
          id: 't1', name: 'LIPID PROFILE', price: 450, sampleType: 'Serum',
          shortName: 'LP', collection: 'testSchema', typeLabel: 'Test',
        ),
        CatalogItemModel(
          id: 't2', name: 'CBC', price: 300, sampleType: 'EDTA',
          shortName: 'CBC', collection: 'testSchema', typeLabel: 'Test',
        ),
      ],
      labs: [LabModel(id: 'lab1', labName: 'OccuHealth Diagnostics')],
    );
    await tester.pumpAndSettle();

    // Saved OccuHealth lab becomes the default (no duplicate built-in option).
    expect(prov.labSelectionKey, 'lab1');
    expect(find.text('Search to add tests'), findsOneWidget);
    expect(find.text('LIPID PROFILE'), findsNothing);

    // Searching reveals matching items only.
    await tester.enterText(find.widgetWithText(TextField, 'Search test, panel or package name...'), 'lip');
    await tester.pumpAndSettle();
    expect(find.text('LIPID PROFILE'), findsOneWidget);
    expect(find.text('CBC'), findsNothing);

    // Add it: a Serum tube with an editable, auto-generated barcode appears.
    await tester.ensureVisible(find.text('LIPID PROFILE'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('LIPID PROFILE'));
    await tester.pumpAndSettle();
    expect(prov.selectedItems, hasLength(1));
    final barcodeField = find.widgetWithText(TextField, 'Serum barcode');
    await tester.ensureVisible(barcodeField);
    expect(find.text('Auto-generated · tap to edit'), findsOneWidget);

    // Edit the barcode; spaces are rejected by the input formatter.
    await tester.enterText(barcodeField, 'TUBE 123');
    await tester.pumpAndSettle();
    expect(prov.sampleVials.single.barcodeId, 'TUBE123');
    expect(prov.isBarcodeEdited('Serum'), isTrue);
    expect(find.text('Entered manually'), findsOneWidget);

    // Empty barcode is flagged and blocks submission.
    await tester.enterText(barcodeField, '');
    await tester.pumpAndSettle();
    expect(find.text('Enter the barcode for this tube'), findsOneWidget);
    expect(prov.hasBarcodeErrors, isTrue);

    // Regenerate restores a valid auto barcode and syncs the field.
    await tester.ensureVisible(find.byTooltip('Generate a new barcode'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Generate a new barcode'));
    await tester.pumpAndSettle();
    final regenerated = prov.sampleVials.single.barcodeId;
    expect(regenerated, startsWith('OH'));
    expect(find.text(regenerated), findsOneWidget);
    expect(prov.hasBarcodeErrors, isFalse);
    expect(tester.takeException(), isNull);
  });
}
