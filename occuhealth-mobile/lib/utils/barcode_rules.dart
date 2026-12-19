/// Rules for a sample-tube barcode, shared by typed, hardware-scanner and
/// camera input so every path accepts exactly the same values.
class BarcodeRules {
  BarcodeRules._();

  static const int maxLength = 40;

  static final RegExp _controlChars = RegExp(r'[\x00-\x1F\x7F]');
  static final RegExp _whitespace = RegExp(r'\s');

  /// Cleans a value read from a label: drops control characters that some
  /// label printers encode (GS1 separators, trailing CR/LF) and outer spaces.
  static String normalize(String? raw) => (raw ?? '').replaceAll(_controlChars, '').trim();

  /// Why [value] cannot be a tube barcode, or null when it can.
  static String? formatError(String value) {
    if (value.isEmpty) return 'Could not read a barcode. Try again';
    if (_whitespace.hasMatch(value)) return 'This code contains spaces, so it is not a tube barcode';
    if (value.length > maxLength) return 'This code is too long for a tube barcode (max $maxLength characters)';
    return null;
  }
}
