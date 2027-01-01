import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import '../models/catalog_item_model.dart';
import '../models/doctor_model.dart';
import '../models/lab_model.dart';
import '../models/wallet_model.dart';
import '../services/booking_service.dart';
import '../services/catalog_service.dart';
import '../utils/barcode_rules.dart';

class SampleVialGroup {
  final String sampleType;
  final String barcodeId;
  final List<String> testNames;
  final List<Map<String, String>> ids;

  SampleVialGroup({
    required this.sampleType,
    required this.barcodeId,
    required this.testNames,
    required this.ids,
  });
}

/// One entry of the doctor / lab pickers. Keys are stable strings (record ids or a
/// built-in sentinel), so the dropdown never depends on object identity.
class PickerOption {
  final String key;
  final String label;
  final bool isBuiltIn;

  const PickerOption({required this.key, required this.label, this.isBuiltIn = false});
}

/// Result of one catalog search: the visible page plus the total match count.
class CatalogSearchResult {
  final List<CatalogItemModel> items;
  final int totalMatches;

  const CatalogSearchResult({required this.items, required this.totalMatches});

  bool get hasMore => totalMatches > items.length;
}

class NewBookingProvider extends ChangeNotifier {
  // Built-in defaults for a new booking (client requirement):
  // doctor = "Self", lab = "OccuHealth".
  static const String selfDoctorKey = '__self__';
  static const String selfDoctorLabel = 'Self';
  static const String defaultLabKey = '__occuhealth__';
  static const String defaultLabName = 'OccuHealth';

  static const int maxBarcodeLength = BarcodeRules.maxLength;
  static const int maxSearchResults = 25;

  // Patient title (salutation) shown before the name. Choosing one sets the
  // gender it implies; titles without a gender (Dr.) leave the gender as is.
  static const String defaultPatientTitle = 'Mr.';
  static const List<String> patientTitles = ['Mr.', 'Mrs.', 'Ms.', 'Miss', 'Master', 'Baby', 'Dr.'];
  static const Map<String, String> _titleGender = {
    'Mr.': 'Male',
    'Master': 'Male',
    'Mrs.': 'Female',
    'Ms.': 'Female',
    'Miss': 'Female',
    'Baby': 'Female',
  };
  // A title typed into the name box is dropped, so it is never doubled ("Mr. Mr. Ravi").
  static final RegExp _typedTitle = RegExp(r'^(mr|mrs|ms|dr|miss|master|baby)(\.|\s)\s*', caseSensitive: false);
  // Words that are only ever titles. "Miss", "Master" and "Baby" can be part of a
  // real name, so they are dropped only when written as a title ("Baby.") or when
  // they repeat the selected title.
  static const Set<String> _pureTitles = {'mr', 'mrs', 'ms', 'dr'};

  // Patient Details
  String _patientTitle = defaultPatientTitle;
  String _patientName = '';
  String _ageValue = '';
  String _ageUnit = 'Yrs';
  String _gender = 'Male';
  String _patientPhone = '';

  // Doctor & Lab (null selection = built-in "Self" / "OccuHealth")
  List<DoctorModel> _doctorList = [];
  DoctorModel? _selectedDoctor;
  String _customDoctorName = '';

  List<LabModel> _labList = [];
  LabModel? _selectedLab;
  String _customLabName = '';
  // A saved lab record that already represents OccuHealth, if the portal has one.
  LabModel? _savedOccuHealthLab;

  // File Attachment
  File? _attachedFile;

  // Discount
  double _discountAmount = 0.0;

  // Booking Meta
  String _barcodeId = '';
  String _clinicalHistory = '';
  WalletModel _wallet = WalletModel(balance: 0);

  // Catalog & Selection
  List<CatalogItemModel> _allCatalog = [];
  String _searchQuery = '';
  final List<CatalogItemModel> _selectedItems = [];

  // One stable barcode per sample type, so the barcode shown on screen is
  // exactly the one submitted (the vial list is rebuilt on every keystroke).
  final Map<String, String> _vialBarcodes = {};
  // Name shown for each tube: the first spelling seen in this booking. Kept until
  // reset, so removing a test never renames a tube and loses its barcode.
  final Map<String, String> _vialNames = {};
  // Sample types whose barcode the user typed/edited (never auto-replaced).
  final Set<String> _editedBarcodeTypes = {};
  // Subset of the above whose barcode was read from the tube label by the camera.
  final Set<String> _scannedBarcodeTypes = {};
  // Barcodes (lower-cased) the server reported as already used by another booking.
  final Set<String> _rejectedBarcodes = {};

  // Loading States
  bool _isLoadingInitial = false;
  bool _isSubmitting = false;
  String? _errorMessage;
  int _initGeneration = 0;

  // Getters
  String get patientTitle => _patientTitle;
  String get patientName => _patientName;

  /// Name as booked and printed: title + name, e.g. "Mrs. Sunita Verma".
  String get patientFullName {
    var name = _patientName.trim();
    final typed = _typedTitle.firstMatch(name);
    if (typed != null) {
      final word = typed.group(1)!.toLowerCase();
      final selected = _patientTitle.replaceAll('.', '').toLowerCase();
      if (_pureTitles.contains(word) || typed.group(2) == '.' || word == selected) {
        name = name.substring(typed.end).trim();
      }
    }
    return name.isEmpty ? '' : '$_patientTitle $name';
  }
  String get ageValue => _ageValue;
  String get ageUnit => _ageUnit;
  String get gender => _gender;
  String get patientPhone => _patientPhone;

  List<DoctorModel> get doctorList => _doctorList;
  DoctorModel? get selectedDoctor => _selectedDoctor;
  String get doctorDisplayName {
    if (_selectedDoctor != null) return _selectedDoctor!.displayName;
    if (_customDoctorName.trim().isNotEmpty) return _customDoctorName.trim();
    return selfDoctorLabel;
  }

  List<LabModel> get labList => _labList;
  LabModel? get selectedLab => _selectedLab;
  String get labDisplayName {
    if (_selectedLab != null) return _selectedLab!.labName;
    if (_customLabName.trim().isNotEmpty) return _customLabName.trim();
    return defaultLabName;
  }

  File? get attachedFile => _attachedFile;
  double get discountAmount => _discountAmount;
  String get barcodeId => _barcodeId;
  String get clinicalHistory => _clinicalHistory;
  WalletModel get wallet => _wallet;

  List<CatalogItemModel> get selectedItems => _selectedItems;
  String get searchQuery => _searchQuery;
  bool get hasSearchQuery => _searchQuery.trim().isNotEmpty;
  bool get isCatalogEmpty => _allCatalog.isEmpty;
  bool get isLoadingInitial => _isLoadingInitial;
  bool get isSubmitting => _isSubmitting;
  String? get errorMessage => _errorMessage;

  static String generateBarcode() {
    final randomNum = 10000000 + Random().nextInt(90000000);
    return 'OH$randomNum';
  }

  // ── Doctor / Lab pickers ─────────────────────────────────────────────────

  /// "Self" first, then the portal's saved doctors (deduplicated by id).
  List<PickerOption> get doctorOptions {
    final seen = <String>{selfDoctorKey};
    return [
      const PickerOption(key: selfDoctorKey, label: selfDoctorLabel, isBuiltIn: true),
      for (final d in _doctorList)
        if (d.id.isNotEmpty && seen.add(d.id)) PickerOption(key: d.id, label: d.fullTitle),
    ];
  }

  String get doctorSelectionKey {
    final id = _selectedDoctor?.id;
    if (id != null && doctorOptions.any((o) => o.key == id)) return id;
    return selfDoctorKey;
  }

  /// OccuHealth first. If the portal already has a saved OccuHealth lab, that record
  /// is the default (so its id is stored on the booking) and no duplicate is shown.
  List<PickerOption> get labOptions {
    final saved = _savedOccuHealthLab;
    final seen = <String>{defaultLabKey};
    final options = <PickerOption>[];
    if (saved == null) {
      options.add(const PickerOption(key: defaultLabKey, label: defaultLabName, isBuiltIn: true));
    } else {
      seen.add(saved.id);
      options.add(PickerOption(key: saved.id, label: saved.labName));
    }
    for (final l in _labList) {
      if (l.id.isNotEmpty && seen.add(l.id)) options.add(PickerOption(key: l.id, label: l.labName));
    }
    return options;
  }

  String get labSelectionKey {
    final options = labOptions;
    final id = _selectedLab?.id;
    if (id != null && options.any((o) => o.key == id)) return id;
    return options.first.key;
  }

  static LabModel? _findOccuHealthLab(List<LabModel> labs) {
    for (final lab in labs) {
      final normalized = lab.labName.toLowerCase().replaceAll(RegExp(r'[^a-z0-9]'), '');
      if (lab.id.isNotEmpty && normalized.contains('occuhealth')) return lab;
    }
    return null;
  }

  void _applyDefaultDoctorAndLab() {
    _selectedDoctor = null; // Self
    _customDoctorName = '';
    _selectedLab = _savedOccuHealthLab; // saved OccuHealth record, or built-in OccuHealth
    _customLabName = '';
  }

  // ── Catalog search (results only appear once the user searches) ─────────

  CatalogSearchResult searchCatalog() {
    final q = _searchQuery.trim().toLowerCase();
    if (q.isEmpty) return const CatalogSearchResult(items: [], totalMatches: 0);

    // Tests, panels and packages are searched together.
    final list = _allCatalog;

    // Rank: exact short code, then name/code prefix, then substring match.
    final ranked = <MapEntry<int, CatalogItemModel>>[];
    for (final item in list) {
      final name = item.name.toLowerCase();
      final short = item.shortName.toLowerCase();
      int? rank;
      if (short.isNotEmpty && short == q) {
        rank = 0;
      } else if (name.startsWith(q) || (short.isNotEmpty && short.startsWith(q))) {
        rank = 1;
      } else if (name.contains(q) || short.contains(q)) {
        rank = 2;
      }
      if (rank != null) ranked.add(MapEntry(rank, item));
    }
    ranked.sort((a, b) {
      final byRank = a.key.compareTo(b.key);
      return byRank != 0 ? byRank : a.value.name.toLowerCase().compareTo(b.value.name.toLowerCase());
    });

    return CatalogSearchResult(
      items: ranked.take(maxSearchResults).map((e) => e.value).toList(),
      totalMatches: ranked.length,
    );
  }

  /// Visible search results (empty until the user types a search).
  List<CatalogItemModel> get filteredCatalog => searchCatalog().items;

  // ── Sample vials & barcodes ──────────────────────────────────────────────

  // Computed Sample Vials (Grouping by sample type)
  List<SampleVialGroup> get sampleVials {
    final Map<String, List<CatalogItemModel>> map = {};

    for (final item in _selectedItems) {
      for (final sType in item.sampleTypesList) {
        final name = _vialNames.putIfAbsent(CatalogItemModel.sampleTypeKey(sType), () => sType);
        map.putIfAbsent(name, () => []).add(item);
      }
    }

    return map.entries.map((entry) {
      final sampleType = entry.key;
      final items = entry.value;

      return SampleVialGroup(
        sampleType: sampleType,
        barcodeId: _vialBarcodes.putIfAbsent(sampleType, generateBarcode),
        testNames: items.map((i) => i.name).toSet().toList(),
        ids: items.map((i) => {'id': i.id, 'collectionName': i.collection}).toList(),
      );
    }).toList();
  }

  bool isBarcodeEdited(String sampleType) => _editedBarcodeTypes.contains(sampleType);

  bool isBarcodeScanned(String sampleType) => _scannedBarcodeTypes.contains(sampleType);

  /// Stores exactly what the user typed (trimmed only on submit) so the text
  /// field and the provider never disagree.
  void setVialBarcode(String sampleType, String value) {
    if (_vialBarcodes[sampleType] == value) return;
    _vialBarcodes[sampleType] = value;
    _editedBarcodeTypes.add(sampleType);
    _scannedBarcodeTypes.remove(sampleType);
    notifyListeners();
  }

  void regenerateVialBarcode(String sampleType) {
    _vialBarcodes[sampleType] = generateBarcode();
    _editedBarcodeTypes.remove(sampleType);
    _scannedBarcodeTypes.remove(sampleType);
    notifyListeners();
  }

  /// Why [barcode] (already normalized) cannot be scanned onto [sampleType]'s
  /// tube, or null when it can. Only the tubes of the current booking count, so
  /// a barcode is never silently shared between two tubes.
  String? scanConflictFor(String sampleType, String barcode) {
    final formatError = BarcodeRules.formatError(barcode);
    if (formatError != null) return formatError;
    final key = barcode.toLowerCase();
    if (_rejectedBarcodes.contains(key)) return 'Already used in another booking. Scan a different tube';
    for (final vial in sampleVials) {
      if (vial.sampleType != sampleType && vial.barcodeId.trim().toLowerCase() == key) {
        return 'Already used for the ${vial.sampleType} tube';
      }
    }
    return null;
  }

  /// Puts a barcode read from the tube label on [sampleType]'s tube, replacing
  /// the auto-generated (or earlier) value completely. It is then submitted as
  /// both Barcode and Confirm Barcode. Returns false and changes nothing when
  /// the value is not allowed (see [scanConflictFor]).
  bool applyScannedBarcode(String sampleType, String rawValue) {
    final barcode = BarcodeRules.normalize(rawValue);
    if (scanConflictFor(sampleType, barcode) != null) return false;
    _vialBarcodes[sampleType] = barcode;
    _editedBarcodeTypes.add(sampleType);
    _scannedBarcodeTypes.add(sampleType);
    notifyListeners();
    return true;
  }

  /// Validation message for a tube's barcode, or null when it is valid.
  String? barcodeErrorFor(String sampleType, {List<SampleVialGroup>? vials}) {
    final value = (_vialBarcodes[sampleType] ?? '').trim();
    if (value.isEmpty) return 'Enter the barcode for this tube';
    if (value.length > maxBarcodeLength) return 'Barcode can be at most $maxBarcodeLength characters';
    if (RegExp(r'\s').hasMatch(value)) return 'Barcode cannot contain spaces';
    final key = value.toLowerCase();
    if (_rejectedBarcodes.contains(key)) return 'Already used in another booking. Enter a different barcode';
    final all = vials ?? sampleVials;
    final sameCount = all.where((v) => v.barcodeId.trim().toLowerCase() == key).length;
    if (sameCount > 1) return 'Each tube needs its own barcode';
    return null;
  }

  bool get hasBarcodeErrors {
    final vials = sampleVials;
    return vials.any((v) => barcodeErrorFor(v.sampleType, vials: vials) != null);
  }

  /// The `tableData` rows sent to the server, one per tube. The portal matches
  /// `barcodeId` against `confirmBarcodeId`, so both always carry the same
  /// value: the one shown (typed, scanned or auto-generated) for that tube.
  List<Map<String, dynamic>> buildTableData([List<SampleVialGroup>? vials]) {
    return (vials ?? sampleVials).map((vial) {
      final barcode = vial.barcodeId.trim();
      return <String, dynamic>{
        'typeOfSample': vial.sampleType,
        'barcodeId': barcode,
        'confirmBarcodeId': barcode,
        'testName': vial.testNames.join(', '),
        'ids': vial.ids,
      };
    }).toList();
  }

  // Price Calculation
  double get subTotal {
    return _selectedItems.fold(0.0, (acc, curr) => acc + curr.price);
  }

  double get grandTotal {
    final total = subTotal - _discountAmount;
    return total > 0 ? total : 0.0;
  }

  // ── Initialize ───────────────────────────────────────────────────────────

  /// Starts a fresh booking (the screen's text fields are new and empty too)
  /// and loads the catalog, doctors and labs for this portal.
  Future<void> initForm(String? userId) async {
    final generation = ++_initGeneration;
    // Drop lists from any previous session / account before loading this portal's.
    _allCatalog = [];
    _doctorList = [];
    _labList = [];
    _savedOccuHealthLab = null;
    _resetState();
    _isLoadingInitial = true;
    _errorMessage = null;
    notifyListeners();

    try {
      final results = await Future.wait([
        CatalogService.getAssignedTests(userId),
        CatalogService.getAllPanels(userId),
        CatalogService.getAllPackages(userId),
        CatalogService.getAllDoctors(userId),
        CatalogService.getAllLabs(userId),
        CatalogService.getWalletBalance(userId),
      ]);
      if (generation != _initGeneration) return;

      final tests = results[0] as List<CatalogItemModel>;
      final panels = results[1] as List<CatalogItemModel>;
      final packages = results[2] as List<CatalogItemModel>;
      _doctorList = results[3] as List<DoctorModel>;
      _labList = results[4] as List<LabModel>;
      _wallet = results[5] as WalletModel;

      _allCatalog = [...tests, ...panels, ...packages];
      _savedOccuHealthLab = _findOccuHealthLab(_labList);
      _applyDefaultDoctorAndLab();
    } catch (e) {
      if (generation != _initGeneration) return;
      _errorMessage = 'Could not load test catalog: ${e.toString()}';
    } finally {
      if (generation == _initGeneration) {
        _isLoadingInitial = false;
        notifyListeners();
      }
    }
  }

  // Form Field Setters
  void setPatientTitle(String title) {
    if (!patientTitles.contains(title)) return;
    _patientTitle = title;
    final impliedGender = _titleGender[title];
    if (impliedGender != null) _gender = impliedGender;
    notifyListeners();
  }

  void setPatientName(String val) {
    _patientName = val;
    notifyListeners();
  }

  void setAge(String val) {
    _ageValue = val;
    notifyListeners();
  }

  void setAgeUnit(String val) {
    _ageUnit = val;
    notifyListeners();
  }

  /// Keeps the title consistent with a manually chosen gender (a "Mr." cannot
  /// stay on a female patient). "Other" keeps the current title.
  void setGender(String val) {
    _gender = val;
    final titleGender = _titleGender[_patientTitle];
    if (titleGender != null && (val == 'Male' || val == 'Female') && titleGender != val) {
      if (val == 'Female') {
        _patientTitle = _patientTitle == 'Master' ? 'Baby' : 'Ms.';
      } else {
        _patientTitle = _patientTitle == 'Baby' ? 'Master' : 'Mr.';
      }
    }
    notifyListeners();
  }

  void setPatientPhone(String val) {
    _patientPhone = val;
    notifyListeners();
  }

  void selectDoctor(DoctorModel? doc) {
    _selectedDoctor = doc;
    _customDoctorName = doc?.displayName ?? '';
    notifyListeners();
  }

  void selectDoctorByKey(String? key) {
    if (key == null || key == selfDoctorKey) {
      selectDoctor(null);
      return;
    }
    final match = _doctorList.where((d) => d.id == key);
    selectDoctor(match.isEmpty ? null : match.first);
  }

  void setCustomDoctorName(String name) {
    _customDoctorName = name;
    _selectedDoctor = null;
    notifyListeners();
  }

  void selectLab(LabModel? lab) {
    _selectedLab = lab;
    _customLabName = lab?.labName ?? '';
    notifyListeners();
  }

  void selectLabByKey(String? key) {
    if (key == null || key == defaultLabKey) {
      selectLab(_savedOccuHealthLab);
      return;
    }
    final match = _labList.where((l) => l.id == key);
    selectLab(match.isEmpty ? _savedOccuHealthLab : match.first);
  }

  void setCustomLabName(String name) {
    _customLabName = name;
    _selectedLab = null;
    notifyListeners();
  }

  void setAttachedFile(File? file) {
    _attachedFile = file;
    notifyListeners();
  }

  void removeAttachedFile() {
    _attachedFile = null;
    notifyListeners();
  }

  void setDiscount(double amount) {
    _discountAmount = amount;
    notifyListeners();
  }

  void setClinicalHistory(String val) {
    _clinicalHistory = val;
    notifyListeners();
  }

  void setSearchQuery(String query) {
    _searchQuery = query;
    notifyListeners();
  }

  // Test Selection Actions
  bool isItemSelected(CatalogItemModel item) {
    return _selectedItems.any((i) => i.id == item.id && i.collection == item.collection);
  }

  void toggleSelectItem(CatalogItemModel item) {
    final index = _selectedItems.indexWhere((i) => i.id == item.id && i.collection == item.collection);
    if (index >= 0) {
      _selectedItems.removeAt(index);
    } else {
      _selectedItems.add(item);
    }
    notifyListeners();
  }

  void removeItem(CatalogItemModel item) {
    _selectedItems.removeWhere((i) => i.id == item.id && i.collection == item.collection);
    notifyListeners();
  }

  // Add New Doctor
  Future<DoctorModel> createDoctor({
    required String firstName,
    required String lastName,
    required String specialization,
    String? address,
    String? userId,
  }) async {
    final doc = await CatalogService.addDoctor(
      firstName: firstName,
      lastName: lastName,
      specialization: specialization,
      address: address,
      userId: userId,
    );
    _doctorList.insert(0, doc);
    _selectedDoctor = doc;
    _customDoctorName = doc.displayName;
    notifyListeners();
    return doc;
  }

  // Add New Lab
  Future<LabModel> createLab({
    required String labName,
    String? labAddress,
    String? userId,
  }) async {
    final lab = await CatalogService.addLab(
      labName: labName,
      labAddress: labAddress,
      userId: userId,
    );
    _labList.insert(0, lab);
    _savedOccuHealthLab ??= _findOccuHealthLab([lab]);
    _selectedLab = lab;
    _customLabName = lab.labName;
    notifyListeners();
    return lab;
  }

  // ── Submit ───────────────────────────────────────────────────────────────

  Future<Map<String, dynamic>> submitBooking({
    required String activeUserId,
    required String activeUsername,
  }) async {
    if (patientFullName.isEmpty) {
      throw Exception('Please enter Patient Name.');
    }
    if (_ageValue.trim().isEmpty) {
      throw Exception('Please enter Patient Age.');
    }
    if (_selectedItems.isEmpty) {
      throw Exception('Please select at least one test, panel, or package.');
    }
    if (hasBarcodeErrors) {
      throw Exception('Please fix the highlighted sample barcodes before booking.');
    }

    _isSubmitting = true;
    _errorMessage = null;
    notifyListeners();

    try {
      final now = DateTime.now();
      final dateStr = DateFormat('yyyy-MM-dd').format(now);
      final timeStr = DateFormat('HH:mm').format(now);

      final vials = sampleVials;
      final tableDataPayload = buildTableData(vials);

      final testIdsPayload = _selectedItems.map((i) => i.id).toList();

      final bId = _barcodeId.isNotEmpty ? _barcodeId : generateBarcode();

      final fields = <String, String>{
        'barcodeId': bId,
        'date': dateStr,
        'time': timeStr,
        'createdbyuser': activeUsername,
        'patientName': patientFullName,
        'year': '$_ageValue $_ageUnit'.trim(),
        'gender': _gender,
        'patientPhone': _patientPhone.trim(),
        'doctorName': doctorDisplayName,
        'savedDoctor': _selectedDoctor?.displayName ?? '',
        'savedDoctorId': _selectedDoctor?.id ?? '',
        'labName': labDisplayName,
        'savedLab': _selectedLab?.labName ?? '',
        'savedLabId': _selectedLab?.id ?? '',
        'clinicalHistory': _clinicalHistory.trim(),
        'total': grandTotal.toStringAsFixed(2),
        'discountamount': _discountAmount.toStringAsFixed(2),
        'discountunit': 'amount',
        'tableData': jsonEncode(tableDataPayload),
        'testIds': jsonEncode(testIdsPayload),
        'userId': activeUserId,
      };

      final result = await BookingService.createBooking(
        fields: fields,
        attachedFile: _attachedFile,
      );

      final confirmedBookingId = result['bookingId']?.toString() ??
          result['booking']?['bookingId']?.toString() ??
          bId;

      _isSubmitting = false;
      notifyListeners();

      return {
        'success': true,
        'bookingId': confirmedBookingId,
        'patientName': patientFullName,
        'total': grandTotal,
        'sampleCount': vials.length,
      };
    } catch (e) {
      _isSubmitting = false;
      final message = _handleSubmitError(e.toString().replaceAll('Exception: ', '').trim());
      _errorMessage = message;
      notifyListeners();
      throw Exception(message);
    }
  }

  /// Turns a server rejection into an actionable message and repairs what we can:
  /// auto-generated barcodes / booking ids are re-issued; barcodes the user typed
  /// are flagged on their field so the user decides the replacement.
  String _handleSubmitError(String message) {
    final duplicate = RegExp(r'(\S+)\s+barcode already present', caseSensitive: false).firstMatch(message);
    if (duplicate != null) {
      final used = duplicate.group(1)!;
      final usedKey = used.toLowerCase();
      var replaced = false;
      for (final entry in _vialBarcodes.entries.toList()) {
        if (entry.value.trim().toLowerCase() != usedKey) continue;
        if (_editedBarcodeTypes.contains(entry.key)) {
          _rejectedBarcodes.add(usedKey);
        } else {
          _vialBarcodes[entry.key] = generateBarcode();
          replaced = true;
        }
      }
      return replaced
          ? 'Barcode $used was already in use, so a new barcode was generated. Please review and book again.'
          : 'Barcode $used is already used in another booking. Please enter a different barcode.';
    }

    if (message.toLowerCase().contains('booking already exists')) {
      _barcodeId = generateBarcode();
      return 'This booking ID was already taken, so a new one was generated. Please book again.';
    }

    return message.isEmpty ? 'Failed to submit booking. Please try again.' : message;
  }

  void _resetState() {
    _patientTitle = defaultPatientTitle;
    _patientName = '';
    _ageValue = '';
    _ageUnit = 'Yrs';
    _gender = 'Male';
    _patientPhone = '';
    _attachedFile = null;
    _discountAmount = 0.0;
    _clinicalHistory = '';
    _barcodeId = generateBarcode();
    _selectedItems.clear();
    _vialBarcodes.clear();
    _vialNames.clear();
    _editedBarcodeTypes.clear();
    _scannedBarcodeTypes.clear();
    _rejectedBarcodes.clear();
    _searchQuery = '';
    _errorMessage = null;
    _isSubmitting = false;
    _applyDefaultDoctorAndLab();
  }

  void resetForm() {
    _resetState();
    notifyListeners();
  }

  /// Test seam: load catalog / doctors / labs without the network.
  @visibleForTesting
  void debugLoadData({
    List<CatalogItemModel> catalog = const [],
    List<DoctorModel> doctors = const [],
    List<LabModel> labs = const [],
  }) {
    _allCatalog = [...catalog];
    _doctorList = [...doctors];
    _labList = [...labs];
    _savedOccuHealthLab = _findOccuHealthLab(_labList);
    _applyDefaultDoctorAndLab();
    notifyListeners();
  }
}
