class CatalogItemModel {
  final String id;
  final String name;
  final double price;
  final String sampleType;
  final String shortName;
  final String collection; // testSchema, addPannel, Package
  final String typeLabel;  // Test, Panel, Package

  CatalogItemModel({
    required this.id,
    required this.name,
    required this.price,
    required this.sampleType,
    required this.shortName,
    required this.collection,
    required this.typeLabel,
  });

  bool get isTest => collection == 'testSchema';
  bool get isPanel => collection == 'addPannel';
  bool get isPackage => collection == 'Package';

  /// Sample tubes this item needs, each named once ("SERUM" and "Serum" are one).
  List<String> get sampleTypesList {
    final byKey = <String, String>{};
    for (final part in sampleType.split(',')) {
      final name = part.replaceAll(RegExp(r'^[\s\[]+|[\s\]]+$'), '').replaceAll(RegExp(r'\s+'), ' ');
      if (name.isEmpty || name.toLowerCase() == 'null') continue;
      byKey.putIfAbsent(sampleTypeKey(name), () => name);
    }
    return byKey.isNotEmpty ? byKey.values.toList() : ['Serum'];
  }

  /// Two sample types with the same key go in the same tube.
  static String sampleTypeKey(String sampleType) => sampleType.trim().toLowerCase();

  /// The server sends a test's sample type as text and a panel's or package's as
  /// a list. A list must be joined: its toString() would give "[SERUM]".
  static String _sampleTypeText(dynamic value, String fallback) {
    if (value is! List) return value?.toString() ?? fallback;
    final names = value.where((e) => e != null).map((e) => e.toString()).toList();
    return names.isNotEmpty ? names.join(',') : fallback;
  }

  factory CatalogItemModel.fromTestJson(Map<String, dynamic> json) {
    final priceVal = json['myPrice'] ?? json['finalPrice'] ?? json['mrpPrice'] ?? json['basePrice'] ?? 0;
    return CatalogItemModel(
      id: json['testId']?.toString() ?? json['_id']?.toString() ?? '',
      name: json['testName']?.toString() ?? json['Name']?.toString() ?? 'Unnamed Test',
      price: double.tryParse(priceVal.toString()) ?? 0.0,
      sampleType: _sampleTypeText(json['sampleType'], 'Blood'),
      shortName: json['Short_name']?.toString() ?? json['shortName']?.toString() ?? '',
      collection: 'testSchema',
      typeLabel: 'Test',
    );
  }

  factory CatalogItemModel.fromPanelJson(Map<String, dynamic> json) {
    final priceVal = json['myPrice'] ?? json['finalPrice'] ?? json['mrpPrice'] ?? json['basePrice'] ?? 0;
    return CatalogItemModel(
      id: json['panelId']?.toString() ?? json['_id']?.toString() ?? '',
      name: json['panelName']?.toString() ?? json['name']?.toString() ?? 'Unnamed Panel',
      price: double.tryParse(priceVal.toString()) ?? 0.0,
      sampleType: _sampleTypeText(json['sampleType'], 'Blood,Serum'),
      shortName: json['Short_name']?.toString() ?? json['short_name']?.toString() ?? '',
      collection: 'addPannel',
      typeLabel: 'Panel',
    );
  }

  factory CatalogItemModel.fromPackageJson(Map<String, dynamic> json) {
    final priceVal = json['myPrice'] ?? json['finalPrice'] ?? json['packageFee'] ?? json['basePrice'] ?? 0;
    return CatalogItemModel(
      id: json['packageId']?.toString() ?? json['_id']?.toString() ?? '',
      name: json['packageName']?.toString() ?? json['name']?.toString() ?? 'Unnamed Package',
      price: double.tryParse(priceVal.toString()) ?? 0.0,
      sampleType: _sampleTypeText(json['sampleType'], 'Blood,Serum'),
      shortName: json['shortName']?.toString() ?? '',
      collection: 'Package',
      typeLabel: 'Package',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'price': price,
      'sampleType': sampleType,
      'shortName': shortName,
      'collection': collection,
      'typeLabel': typeLabel,
    };
  }
}

