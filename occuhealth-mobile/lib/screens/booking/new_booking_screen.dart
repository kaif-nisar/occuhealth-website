import 'dart:io';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:provider/provider.dart';
import '../../models/doctor_model.dart';
import '../../models/lab_model.dart';
import '../../providers/auth_provider.dart';
import '../../providers/new_booking_provider.dart';
import '../../theme/app_colors.dart';
import '../../widgets/add_doctor_dialog.dart';
import '../../widgets/add_lab_dialog.dart';
import '../../widgets/booking_success_dialog.dart';
import '../../widgets/custom_button.dart';
import '../../widgets/custom_text_field.dart';
import '../../widgets/tube_barcode_scanner.dart';
import '../reports/enter_result_screen.dart';
import 'list_bookings_screen.dart';

class NewBookingScreen extends StatefulWidget {
  /// Replaces the camera scanner in tests.
  @visibleForTesting
  final TubeScanLauncher? scanLauncher;

  const NewBookingScreen({super.key, this.scanLauncher});

  @override
  State<NewBookingScreen> createState() => _NewBookingScreenState();
}

class _NewBookingScreenState extends State<NewBookingScreen> {
  final _patientNameController = TextEditingController();
  final _ageValueController = TextEditingController();
  final _phoneController = TextEditingController();
  final _searchTestController = TextEditingController();

  // Section 2 (Doctor & Laboratory) starts collapsed; its defaults (Self / OccuHealth)
  // are shown in the header summary, so it only needs opening to change them.
  bool _doctorLabExpanded = false;

  // One focus node per tube barcode field, so Enter (keyboard or a USB /
  // Bluetooth barcode scanner) moves straight to the next tube.
  final Map<String, FocusNode> _barcodeFocus = {};
  // Blocks a double tap from opening two camera scanners.
  bool _scanInProgress = false;

  FocusNode _barcodeFocusFor(String sampleType) =>
      _barcodeFocus.putIfAbsent(sampleType, () => FocusNode(debugLabel: 'barcode-$sampleType'));

  bool get _canScan => widget.scanLauncher != null || isCameraScanSupported;

  void _clearFormFields() {
    _patientNameController.clear();
    _ageValueController.clear();
    _phoneController.clear();
    _searchTestController.clear();
    setState(() => _doctorLabExpanded = false);
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final auth = Provider.of<AuthProvider>(context, listen: false);
      final newBookingProv = Provider.of<NewBookingProvider>(context, listen: false);
      newBookingProv.initForm(auth.user?.id);
    });
  }

  @override
  void dispose() {
    _patientNameController.dispose();
    _ageValueController.dispose();
    _phoneController.dispose();
    _searchTestController.dispose();
    for (final node in _barcodeFocus.values) {
      node.dispose();
    }
    super.dispose();
  }

  /// Opens the camera for [vials], in order. Each scan is saved on its own tube
  /// as soon as it is read, so nothing is lost if the scanner is closed early.
  Future<void> _scanTubes(NewBookingProvider prov, List<SampleVialGroup> vials) async {
    if (_scanInProgress || vials.isEmpty) return;
    _scanInProgress = true;
    FocusScope.of(context).unfocus();
    try {
      final launch = widget.scanLauncher ?? showTubeBarcodeScanner;
      final result = await launch(
        context,
        targets: [
          for (final vial in vials) TubeScanTarget(sampleType: vial.sampleType, detail: vial.testNames.join(', ')),
        ],
        check: prov.scanConflictFor,
        onScanned: prov.applyScannedBarcode,
      );
      if (!mounted) return;

      final manual = result.manualEntryFor;
      if (manual != null) {
        // "Type instead": put the cursor in that tube's field, value selected.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _barcodeFocusFor(manual).requestFocus();
        });
      } else if (vials.length > 1 && result.scanned.isNotEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('${result.scanned.length} of ${vials.length} tube barcodes scanned'),
            backgroundColor: AppColors.successDark,
            duration: const Duration(seconds: 2),
          ),
        );
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Could not open the scanner: ${e.toString().replaceAll('Exception: ', '')}'),
          backgroundColor: AppColors.danger,
        ),
      );
    } finally {
      _scanInProgress = false;
    }
  }

  Future<void> _pickAttachment(NewBookingProvider prov) async {
    try {
      final result = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: ['jpg', 'jpeg', 'png', 'pdf'],
      );

      if (result != null && result.files.single.path != null) {
        prov.setAttachedFile(File(result.files.single.path!));
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Attached: ${result.files.single.name}'),
            backgroundColor: AppColors.successDark,
            duration: const Duration(seconds: 2),
          ),
        );
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('File picker error: ${e.toString()}'),
          backgroundColor: AppColors.danger,
        ),
      );
    }
  }

  void _openAddDoctorDialog(NewBookingProvider prov, String? userId) async {
    final result = await showDialog<DoctorModel>(
      context: context,
      builder: (_) => AddDoctorDialog(
        onAdd: ({
          required String firstName,
          required String lastName,
          required String specialization,
          String? address,
        }) {
          return prov.createDoctor(
            firstName: firstName,
            lastName: lastName,
            specialization: specialization,
            address: address,
            userId: userId,
          );
        },
      ),
    );

    if (result != null && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Doctor "${result.displayName}" added successfully!'),
          backgroundColor: AppColors.success,
        ),
      );
    }
  }

  void _openAddLabDialog(NewBookingProvider prov, String? userId) async {
    final result = await showDialog<LabModel>(
      context: context,
      builder: (_) => AddLabDialog(
        onAdd: ({
          required String labName,
          String? labAddress,
        }) {
          return prov.createLab(
            labName: labName,
            labAddress: labAddress,
            userId: userId,
          );
        },
      ),
    );

    if (result != null && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Lab "${result.labName}" added successfully!'),
          backgroundColor: AppColors.success,
        ),
      );
    }
  }

  Future<void> _handleSubmitBooking(NewBookingProvider prov, AuthProvider auth) async {
    prov.setPatientName(_patientNameController.text.trim());
    prov.setAge(_ageValueController.text.trim());
    prov.setPatientPhone(_phoneController.text.trim());

    try {
      final res = await prov.submitBooking(
        activeUserId: auth.user?.id ?? '',
        activeUsername: auth.user?.username ?? 'user',
      );

      final bookingId = res['bookingId']?.toString() ?? prov.barcodeId;
      final patientName = res['patientName']?.toString() ?? prov.patientFullName;
      final total = (res['total'] as num?)?.toDouble() ?? prov.grandTotal;
      final sampleCount = (res['sampleCount'] as num?)?.toInt() ?? prov.sampleVials.length;

      if (!mounted) return;

      // Show Popup Modal with visible [Enter Result] and [List Booking] buttons!
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (_) => BookingSuccessDialog(
          bookingId: bookingId,
          patientName: patientName,
          totalAmount: total,
          sampleCount: sampleCount,
          isAdmin: auth.isAdmin,
          onEnterResult: () {
            // Navigate directly to Enter Result screen for this booking
            Navigator.of(context).pushReplacement(
              MaterialPageRoute(
                builder: (_) => EnterResultScreen(
                  bookingId: bookingId,
                  patientName: patientName,
                  doctorName: prov.doctorDisplayName,
                  age: '${_ageValueController.text} ${prov.ageUnit}',
                  gender: prov.gender,
                  phone: _phoneController.text,
                ),
              ),
            );
          },
          onListBooking: () {
            // Navigate to List Booking screen
            Navigator.of(context).pushReplacement(
              MaterialPageRoute(builder: (_) => const ListBookingsScreen()),
            );
          },
          onNewBooking: () {
            prov.resetForm();
            if (mounted) _clearFormFields();
          },
        ),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(e.toString().replaceAll('Exception: ', '')),
          backgroundColor: AppColors.danger,
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final auth = Provider.of<AuthProvider>(context);
    final prov = Provider.of<NewBookingProvider>(context);
    final vials = prov.sampleVials;

    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('New Patient Booking'),
            Text(
              'ID: ${prov.barcodeId} • Fast Registration',
              style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: AppColors.textMuted),
            ),
          ],
        ),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh_rounded, color: AppColors.textSecondary),
            tooltip: 'Reset Form',
            onPressed: () {
              prov.resetForm();
              _clearFormFields();
            },
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: prov.isLoadingInitial
          ? const Center(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  CircularProgressIndicator(),
                  SizedBox(height: 14),
                  Text('Loading tests, doctors & labs...', style: TextStyle(color: AppColors.textMuted)),
                ],
              ),
            )
          : SingleChildScrollView(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  // SECTION 1: Patient demographic fields (Name, Age, Unit, Gender, Phone)
                  _cardSection(
                    title: '1. Patient Information',
                    icon: Icons.person_rounded,
                    children: [
                      const Text(
                        'Patient Full Name *',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                          color: AppColors.textSecondary,
                          letterSpacing: 0.2,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Row(
                        children: [
                          // Title (Mr. / Mrs. / ...) — also sets the gender below.
                          SizedBox(
                            width: 104,
                            child: _dropdownBox(
                              DropdownButton<String>(
                                value: prov.patientTitle,
                                isExpanded: true,
                                borderRadius: BorderRadius.circular(14),
                                items: NewBookingProvider.patientTitles.map((t) {
                                  return DropdownMenuItem(
                                    value: t,
                                    child: Text(
                                      t,
                                      style: const TextStyle(
                                        fontSize: 14,
                                        fontWeight: FontWeight.w600,
                                        color: AppColors.textPrimary,
                                      ),
                                    ),
                                  );
                                }).toList(),
                                onChanged: (val) {
                                  if (val != null) prov.setPatientTitle(val);
                                },
                              ),
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: CustomTextField(
                              label: '',
                              hint: 'Enter patient full name',
                              controller: _patientNameController,
                              prefixIcon: const Icon(Icons.badge_outlined, color: AppColors.textMuted),
                              onChanged: prov.setPatientName,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 14),
                      Row(
                        children: [
                          Expanded(
                            flex: 2,
                            child: CustomTextField(
                              label: 'Age *',
                              hint: 'e.g. 32',
                              controller: _ageValueController,
                              keyboardType: TextInputType.number,
                              onChanged: prov.setAge,
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            flex: 2,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text(
                                  'Unit',
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w700,
                                    color: AppColors.textSecondary,
                                  ),
                                ),
                                const SizedBox(height: 6),
                                _dropdownBox(
                                  DropdownButton<String>(
                                    value: prov.ageUnit,
                                    isExpanded: true,
                                    items: ['Yrs', 'Mos', 'Days'].map((u) {
                                      return DropdownMenuItem(value: u, child: Text(u));
                                    }).toList(),
                                    onChanged: (val) {
                                      if (val != null) prov.setAgeUnit(val);
                                    },
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            flex: 3,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text(
                                  'Gender',
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w700,
                                    color: AppColors.textSecondary,
                                  ),
                                ),
                                const SizedBox(height: 6),
                                _dropdownBox(
                                  DropdownButton<String>(
                                    value: prov.gender,
                                    isExpanded: true,
                                    items: ['Male', 'Female', 'Other'].map((g) {
                                      return DropdownMenuItem(value: g, child: Text(g));
                                    }).toList(),
                                    onChanged: (val) {
                                      if (val != null) prov.setGender(val);
                                    },
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 14),
                      CustomTextField(
                        label: 'Patient Mobile Number',
                        hint: '10-digit mobile number',
                        controller: _phoneController,
                        keyboardType: TextInputType.phone,
                        prefixIcon: const Icon(Icons.phone_outlined, color: AppColors.textMuted),
                        onChanged: prov.setPatientPhone,
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),

                  // SECTION 2: Referring Doctor & Laboratory selection with quick-add dialogs.
                  // Collapsed by default; defaults are Doctor = Self and Lab = OccuHealth.
                  _collapsibleCardSection(
                    title: '2. Doctor & Laboratory',
                    icon: Icons.local_hospital_outlined,
                    expanded: _doctorLabExpanded,
                    onToggle: () => setState(() => _doctorLabExpanded = !_doctorLabExpanded),
                    collapsedSummary: [
                      'Doctor: ${prov.doctorDisplayName}',
                      'Lab: ${prov.labDisplayName}',
                      if (prov.attachedFile != null) 'File attached',
                    ].join('  •  '),
                    children: [
                      // Referring doctor selector with + Add New Doctor shortcut
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Flexible(
                            child: Text(
                              'Referring Doctor',
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.textSecondary),
                            ),
                          ),
                          InkWell(
                            onTap: () => _openAddDoctorDialog(prov, auth.user?.id),
                            child: const Padding(
                              padding: EdgeInsets.symmetric(vertical: 2, horizontal: 4),
                              child: Text(
                                '+ Add New Doctor',
                                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.primary),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Container(
                        height: 48,
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: AppColors.border, width: 1.2),
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            value: prov.doctorSelectionKey,
                            isExpanded: true,
                            items: prov.doctorOptions.map(_pickerItem).toList(),
                            onChanged: prov.selectDoctorByKey,
                          ),
                        ),
                      ),
                      const SizedBox(height: 14),

                      // Laboratory / Hospital selector with + Add New Lab button
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Flexible(
                            child: Text(
                              'Laboratory / Hospital',
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.textSecondary),
                            ),
                          ),
                          InkWell(
                            onTap: () => _openAddLabDialog(prov, auth.user?.id),
                            child: const Padding(
                              padding: EdgeInsets.symmetric(vertical: 2, horizontal: 4),
                              child: Text(
                                '+ Add New Lab',
                                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.primary),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Container(
                        height: 48,
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: AppColors.border, width: 1.2),
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            value: prov.labSelectionKey,
                            isExpanded: true,
                            items: prov.labOptions.map(_pickerItem).toList(),
                            onChanged: prov.selectLabByKey,
                          ),
                        ),
                      ),
                      const SizedBox(height: 14),

                      // Prescription / Requisition file attachment
                      const Text(
                        'Prescription / Requisition File',
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.textSecondary),
                      ),
                      const SizedBox(height: 6),
                      if (prov.attachedFile == null) ...[
                        OutlinedButton.icon(
                          style: OutlinedButton.styleFrom(
                            backgroundColor: Colors.white,
                            side: const BorderSide(color: AppColors.border, width: 1.2),
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                            padding: const EdgeInsets.symmetric(vertical: 13, horizontal: 16),
                          ),
                          onPressed: () => _pickAttachment(prov),
                          icon: const Icon(Icons.attach_file_rounded, color: AppColors.primary),
                          label: const Text(
                            'Upload Prescription / Requisition',
                            style: TextStyle(color: AppColors.primary, fontWeight: FontWeight.w700),
                          ),
                        ),
                      ] else ...[
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                          decoration: BoxDecoration(
                            color: AppColors.primaryLight,
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(color: AppColors.primary.withValues(alpha: 0.3)),
                          ),
                          child: Row(
                            children: [
                              const Icon(Icons.description_rounded, color: AppColors.primary, size: 24),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Text(
                                  prov.attachedFile!.path.split(Platform.pathSeparator).last,
                                  style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                              IconButton(
                                icon: const Icon(Icons.cancel_rounded, color: AppColors.danger, size: 20),
                                onPressed: prov.removeAttachedFile,
                              ),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 16),

                  // SECTION 3: Interactive test, panel & package selection
                  _cardSection(
                    title: '3. Select Tests & Packages',
                    icon: Icons.science_outlined,
                    children: [
                      // Search Bar
                      TextField(
                        controller: _searchTestController,
                        onChanged: prov.setSearchQuery,
                        decoration: InputDecoration(
                          hintText: 'Search test, panel or package name...',
                          prefixIcon: const Icon(Icons.search_rounded, color: AppColors.textMuted),
                          suffixIcon: _searchTestController.text.isNotEmpty
                              ? IconButton(
                                  icon: const Icon(Icons.clear_rounded, size: 18),
                                  onPressed: () {
                                    _searchTestController.clear();
                                    prov.setSearchQuery('');
                                  },
                                )
                              : null,
                          contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                        ),
                      ),
                      const SizedBox(height: 12),

                      // Search results: tests / panels / packages appear ONLY after the
                      // user types a search — nothing is listed up front.
                      _buildCatalogResults(prov),

                      // Selected Tests Tags Summary
                      if (prov.selectedItems.isNotEmpty) ...[
                        const SizedBox(height: 18),
                        const Divider(),
                        const SizedBox(height: 10),
                        Wrap(
                          alignment: WrapAlignment.spaceBetween,
                          spacing: 12,
                          runSpacing: 4,
                          children: [
                            Text(
                              'Selected Items (${prov.selectedItems.length}):',
                              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: AppColors.textPrimary),
                            ),
                            Text(
                              'Subtotal: ₹${prov.subTotal.toStringAsFixed(2)}',
                              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w800, color: AppColors.primary),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: prov.selectedItems.map((item) {
                            return Chip(
                              backgroundColor: AppColors.primarySoft,
                              deleteIcon: const Icon(Icons.close_rounded, size: 16, color: AppColors.primaryDark),
                              onDeleted: () => prov.removeItem(item),
                              label: Text(
                                '${item.name} (₹${item.price.toInt()})',
                                style: const TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w700,
                                  color: AppColors.primaryDark,
                                ),
                              ),
                            );
                          }).toList(),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 16),
                  // SECTION 4: Sample tubes & barcodes. Barcodes are auto-generated; staff
                  // scan (or type) the label already printed on each tube to replace them.
                  if (vials.isNotEmpty) ...[
                    _cardSection(
                      title: '4. Sample Collection Vials (${vials.length} ${vials.length == 1 ? 'Tube' : 'Tubes'})',
                      icon: Icons.biotech_rounded,
                      children: [
                        Text(
                          _canScan
                              ? 'Tap the scan button next to a tube to read its label with the camera. '
                                  'The auto-generated barcode is replaced completely. You can also type a barcode.'
                              : 'Barcodes are generated automatically. Tap a barcode to edit it '
                                  'and match the label on the collection tube.',
                          style: const TextStyle(fontSize: 11.5, height: 1.4, color: AppColors.textMuted),
                        ),
                        if (_canScan && vials.length > 1) ...[
                          const SizedBox(height: 12),
                          _scanAllButton(prov, vials),
                        ],
                        const SizedBox(height: 12),
                        for (var i = 0; i < vials.length; i++) _vialCard(prov, vials, i),
                      ],
                    ),
                    const SizedBox(height: 16),
                  ],

                  // SECTION 5: Billing Summary
                  _cardSection(
                    title: '5. Billing Summary',
                    icon: Icons.receipt_long_rounded,
                    children: [
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Text('Subtotal:', style: TextStyle(color: AppColors.textMuted, fontSize: 13)),
                          Text('₹${prov.subTotal.toStringAsFixed(2)}', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Flexible(
                            child: Text('Discount Applied:', style: TextStyle(color: AppColors.textMuted, fontSize: 13)),
                          ),
                          Text('-₹${prov.discountAmount.toStringAsFixed(2)}', style: const TextStyle(fontWeight: FontWeight.w700, color: AppColors.danger, fontSize: 13)),
                        ],
                      ),
                      const SizedBox(height: 10),
                      const Divider(),
                      const SizedBox(height: 6),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          const Flexible(
                            child: Text(
                              'Grand Total:',
                              style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: AppColors.textPrimary),
                            ),
                          ),
                          Text(
                            '₹${prov.grandTotal.toStringAsFixed(2)}',
                            style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 20, color: AppColors.success),
                          ),
                        ],
                      ),
                    ],
                  ),
                  const SizedBox(height: 24),

                  // Submit Booking button
                  CustomButton(
                    text: 'Confirm & Book Test',
                    variant: ButtonVariant.primary,
                    height: 54,
                    isLoading: prov.isSubmitting,
                    icon: const Icon(Icons.check_circle_rounded, color: Colors.white, size: 22),
                    onPressed: () => _handleSubmitBooking(prov, auth),
                  ),
                  const SizedBox(height: 32),
                ],
              ),
            ),
    );
  }

  /// Scans every tube that has no scanned barcode yet (or all, once each has
  /// one), one after another, without closing the camera in between.
  Widget _scanAllButton(NewBookingProvider prov, List<SampleVialGroup> vials) {
    final pending = vials.where((v) => !prov.isBarcodeScanned(v.sampleType)).toList();
    final String label;
    if (pending.isEmpty) {
      label = 'Rescan all ${vials.length} tubes';
    } else if (pending.length == vials.length) {
      label = 'Scan all ${vials.length} tubes one by one';
    } else {
      label = 'Scan remaining ${pending.length} ${pending.length == 1 ? 'tube' : 'tubes'}';
    }
    return SizedBox(
      width: double.infinity,
      child: FilledButton.icon(
        onPressed: () => _scanTubes(prov, pending.isEmpty ? vials : pending),
        icon: const Icon(Icons.qr_code_scanner_rounded, size: 20),
        label: Text(label),
        style: FilledButton.styleFrom(
          backgroundColor: AppColors.primaryLight,
          foregroundColor: AppColors.primaryDark,
          padding: const EdgeInsets.symmetric(vertical: 13, horizontal: 16),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
          textStyle: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14),
        ),
      ),
    );
  }

  Widget _vialCard(NewBookingProvider prov, List<SampleVialGroup> vials, int index) {
    final vial = vials[index];
    final isLast = index == vials.length - 1;
    final barcodeError = prov.barcodeErrorFor(vial.sampleType, vials: vials);
    return Container(
      key: ValueKey('vial-${vial.sampleType}'),
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.surfaceSecondary,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: barcodeError != null ? AppColors.danger.withValues(alpha: 0.45) : AppColors.border,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(Icons.opacity_rounded, color: AppColors.danger, size: 20),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Vial: ${vial.sampleType}',
                      style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 13),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      vial.testNames.join(', '),
                      style: const TextStyle(fontSize: 11, color: AppColors.textMuted),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _VialBarcodeField(
            key: ValueKey('barcode-${vial.sampleType}'),
            sampleType: vial.sampleType,
            value: vial.barcodeId,
            errorText: barcodeError,
            isEdited: prov.isBarcodeEdited(vial.sampleType),
            isScanned: prov.isBarcodeScanned(vial.sampleType),
            maxLength: NewBookingProvider.maxBarcodeLength,
            focusNode: _barcodeFocusFor(vial.sampleType),
            textInputAction: isLast ? TextInputAction.done : TextInputAction.next,
            onSubmitted: () {
              if (isLast) {
                _barcodeFocusFor(vial.sampleType).unfocus();
              } else {
                _barcodeFocusFor(vials[index + 1].sampleType).requestFocus();
              }
            },
            onChanged: (value) => prov.setVialBarcode(vial.sampleType, value),
            onRegenerate: () => prov.regenerateVialBarcode(vial.sampleType),
            onScan: _canScan ? () => _scanTubes(prov, [vial]) : null,
          ),
        ],
      ),
    );
  }

  /// White bordered box matching the text fields, for the compact dropdowns.
  Widget _dropdownBox(DropdownButton<String> dropdown) {
    return Container(
      height: 48,
      padding: const EdgeInsets.symmetric(horizontal: 12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppColors.border, width: 1.2),
      ),
      child: DropdownButtonHideUnderline(child: dropdown),
    );
  }

  DropdownMenuItem<String> _pickerItem(PickerOption option) {
    return DropdownMenuItem<String>(
      value: option.key,
      child: Text(
        option.label,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 14,
          fontWeight: option.isBuiltIn ? FontWeight.w700 : FontWeight.w500,
          color: AppColors.textPrimary,
        ),
      ),
    );
  }

  /// Section 3 body. Nothing is listed until the user types a search; then the
  /// best matches (ranked) are shown as tappable chips.
  Widget _buildCatalogResults(NewBookingProvider prov) {
    if (prov.isCatalogEmpty) {
      return _catalogHint(
        icon: Icons.inventory_2_outlined,
        title: 'No tests available',
        message: prov.errorMessage ?? 'No tests, panels or packages are assigned to your account yet.',
      );
    }

    if (!prov.hasSearchQuery) {
      return _catalogHint(
        icon: Icons.manage_search_rounded,
        title: 'Search to add tests',
        message: 'Type a test, panel or package name (or its short code). Matching items will appear here.',
      );
    }

    final result = prov.searchCatalog();
    if (result.items.isEmpty) {
      return _catalogHint(
        icon: Icons.search_off_rounded,
        title: 'No matches for "${prov.searchQuery.trim()}"',
        message: 'No tests, panels or packages match this search. Check the spelling or try a shorter name or code.',
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Expanded(
              child: Text(
                'Tap to add to booking:',
                style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppColors.textMuted),
              ),
            ),
            Text(
              result.hasMore
                  ? 'Top ${result.items.length} of ${result.totalMatches}'
                  : '${result.totalMatches} ${result.totalMatches == 1 ? 'match' : 'matches'}',
              style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppColors.textMuted),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: result.items.map((item) {
            final isSelected = prov.isItemSelected(item);
            return FilterChip(
              selected: isSelected,
              showCheckmark: isSelected,
              checkmarkColor: Colors.white,
              backgroundColor: Colors.white,
              selectedColor: AppColors.primary,
              tooltip: '${item.typeLabel}: ${item.name}',
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
                side: BorderSide(
                  color: isSelected ? AppColors.primary : AppColors.border,
                  width: 1.2,
                ),
              ),
              label: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Flexible(
                    child: Text(
                      item.name,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: isSelected ? FontWeight.w700 : FontWeight.w600,
                        color: isSelected ? Colors.white : AppColors.textPrimary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
                    decoration: BoxDecoration(
                      color: isSelected ? Colors.white.withValues(alpha: 0.25) : AppColors.primaryLight,
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      '₹${item.price.toInt()}',
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w800,
                        color: isSelected ? Colors.white : AppColors.primaryDark,
                      ),
                    ),
                  ),
                ],
              ),
              onSelected: (_) => prov.toggleSelectItem(item),
            );
          }).toList(),
        ),
        if (result.hasMore) ...[
          const SizedBox(height: 8),
          const Text(
            'Refine your search to see more results.',
            style: TextStyle(fontSize: 11, color: AppColors.textMuted),
          ),
        ],
      ],
    );
  }

  Widget _catalogHint({required IconData icon, required String title, required String message}) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 18),
      decoration: BoxDecoration(
        color: AppColors.surfaceSecondary,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppColors.border),
      ),
      child: Column(
        children: [
          Icon(icon, size: 30, color: AppColors.textLight),
          const SizedBox(height: 8),
          Text(
            title,
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: AppColors.textSecondary),
          ),
          const SizedBox(height: 4),
          Text(
            message,
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 11.5, height: 1.4, color: AppColors.textMuted),
          ),
        ],
      ),
    );
  }

  /// A card whose body expands / collapses from a tappable header. When
  /// collapsed, [collapsedSummary] shows the current values.
  Widget _collapsibleCardSection({
    required String title,
    required IconData icon,
    required bool expanded,
    required VoidCallback onToggle,
    required String collapsedSummary,
    required List<Widget> children,
  }) {
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: AppColors.border, width: 1.2),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.02),
            blurRadius: 8,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Semantics(
            button: true,
            expanded: expanded,
            label: '$title. ${expanded ? 'Tap to collapse' : 'Tap to expand. $collapsedSummary'}',
            excludeSemantics: true,
            child: InkWell(
              onTap: onToggle,
              borderRadius: BorderRadius.circular(18),
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Row(
                  children: [
                    Icon(icon, size: 18, color: AppColors.primary),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            title,
                            style: const TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w800,
                              color: AppColors.textPrimary,
                              letterSpacing: -0.2,
                            ),
                          ),
                          if (!expanded) ...[
                            const SizedBox(height: 4),
                            Text(
                              collapsedSummary,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                                color: AppColors.textMuted,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      expanded ? 'Hide' : 'Change',
                      style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.primary),
                    ),
                    AnimatedRotation(
                      turns: expanded ? 0.5 : 0,
                      duration: const Duration(milliseconds: 200),
                      child: const Icon(Icons.keyboard_arrow_down_rounded, color: AppColors.primary),
                    ),
                  ],
                ),
              ),
            ),
          ),
          ClipRect(
            child: AnimatedSize(
              duration: const Duration(milliseconds: 220),
              curve: Curves.easeInOut,
              alignment: Alignment.topCenter,
              child: expanded
                  ? Padding(
                      padding: const EdgeInsets.fromLTRB(18, 0, 18, 18),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: children,
                      ),
                    )
                  : const SizedBox(width: double.infinity),
            ),
          ),
        ],
      ),
    );
  }

  Widget _cardSection({
    required String title,
    required IconData icon,
    required List<Widget> children,
  }) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: AppColors.border, width: 1.2),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.02),
            blurRadius: 8,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 18, color: AppColors.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w800,
                    color: AppColors.textPrimary,
                    letterSpacing: -0.2,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          ...children,
        ],
      ),
    );
  }
}


/// Editable barcode input for one sample tube, with its own scan button.
///
/// Owns its TextEditingController so typing never loses the cursor position; when
/// the provider changes the value itself (scan, regenerate, reset, duplicate
/// repair) the controller is synced in [didUpdateWidget].
class _VialBarcodeField extends StatefulWidget {
  final String sampleType;
  final String value;
  final String? errorText;
  final bool isEdited;
  final bool isScanned;
  final int maxLength;
  final FocusNode focusNode;
  final TextInputAction textInputAction;
  final VoidCallback onSubmitted;
  final ValueChanged<String> onChanged;
  final VoidCallback onRegenerate;

  /// Opens the camera for this tube only; null hides the scan button.
  final VoidCallback? onScan;

  const _VialBarcodeField({
    super.key,
    required this.sampleType,
    required this.value,
    required this.errorText,
    required this.isEdited,
    required this.isScanned,
    required this.maxLength,
    required this.focusNode,
    required this.textInputAction,
    required this.onSubmitted,
    required this.onChanged,
    required this.onRegenerate,
    this.onScan,
  });

  @override
  State<_VialBarcodeField> createState() => _VialBarcodeFieldState();
}

class _VialBarcodeFieldState extends State<_VialBarcodeField> {
  late final TextEditingController _controller = TextEditingController(text: widget.value);

  @override
  void initState() {
    super.initState();
    widget.focusNode.addListener(_handleFocusChange);
  }

  @override
  void didUpdateWidget(covariant _VialBarcodeField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode) {
      oldWidget.focusNode.removeListener(_handleFocusChange);
      widget.focusNode.addListener(_handleFocusChange);
    }
    if (widget.value != _controller.text) {
      _controller.value = TextEditingValue(
        text: widget.value,
        selection: TextSelection.collapsed(offset: widget.value.length),
      );
    }
  }

  @override
  void dispose() {
    widget.focusNode.removeListener(_handleFocusChange);
    _controller.dispose();
    super.dispose();
  }

  /// An auto-generated or scanned barcode is replaced as a whole: select it on
  /// focus so typing, or a USB / Bluetooth barcode scanner, overwrites it
  /// instead of appending. A value the user is typing keeps the cursor.
  void _handleFocusChange() {
    if (!widget.focusNode.hasFocus || (widget.isEdited && !widget.isScanned)) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.focusNode.hasFocus) return;
      _controller.selection = TextSelection(baseOffset: 0, extentOffset: _controller.text.length);
    });
  }

  String? get _helperText {
    if (widget.errorText != null) return null;
    if (widget.isScanned) return 'Scanned · saved as Barcode & Confirm Barcode';
    return widget.isEdited ? 'Entered manually' : 'Auto-generated · tap to edit';
  }

  @override
  Widget build(BuildContext context) {
    final field = TextField(
      controller: _controller,
      focusNode: widget.focusNode,
      onChanged: widget.onChanged,
      // Replaces the default "next focusable" jump, which would land on the
      // buttons; Enter goes to the next tube's barcode instead.
      onEditingComplete: widget.onSubmitted,
      autocorrect: false,
      enableSuggestions: false,
      textCapitalization: TextCapitalization.characters,
      textInputAction: widget.textInputAction,
      inputFormatters: [
        FilteringTextInputFormatter.deny(RegExp(r'\s')),
        LengthLimitingTextInputFormatter(widget.maxLength),
      ],
      style: const TextStyle(
        fontSize: 15,
        fontWeight: FontWeight.w800,
        letterSpacing: 0.6,
        color: AppColors.textPrimary,
      ),
      decoration: InputDecoration(
        labelText: '${widget.sampleType} barcode',
        isDense: true,
        prefixIcon: widget.isScanned
            ? const Icon(Icons.verified_rounded, color: AppColors.success)
            : const Icon(Icons.qr_code_2_rounded, color: AppColors.primary),
        suffixIcon: ExcludeFocus(
          child: IconButton(
            tooltip: 'Generate a new barcode',
            icon: const Icon(Icons.autorenew_rounded, size: 20, color: AppColors.textSecondary),
            onPressed: widget.onRegenerate,
          ),
        ),
        errorText: widget.errorText,
        errorMaxLines: 2,
        helperText: _helperText,
        helperMaxLines: 2,
        helperStyle: widget.isScanned
            ? const TextStyle(color: AppColors.successDark, fontWeight: FontWeight.w600)
            : null,
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: const BorderSide(color: AppColors.danger, width: 2),
        ),
      ),
    );

    final onScan = widget.onScan;
    if (onScan == null) return field;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(child: field),
        const SizedBox(width: 8),
        ExcludeFocus(
          child: IconButton.filled(
            tooltip: 'Scan ${widget.sampleType} tube barcode',
            onPressed: onScan,
            icon: const Icon(Icons.qr_code_scanner_rounded, size: 24),
            style: IconButton.styleFrom(
              backgroundColor: AppColors.primary,
              foregroundColor: Colors.white,
              fixedSize: const Size(48, 48),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
            ),
          ),
        ),
      ],
    );
  }
}
