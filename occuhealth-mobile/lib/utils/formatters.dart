import 'package:intl/intl.dart';

/// Number / date formatting shared by the dashboard (Indian grouping, ₹).
class Formatters {
  static final NumberFormat _inrFull = NumberFormat.currency(locale: 'en_IN', symbol: '₹', decimalDigits: 0);
  static final NumberFormat _countFull = NumberFormat.decimalPattern('en_IN');

  /// ₹1,23,456
  static String inr(num value) => _inrFull.format(value);

  /// 1,23,456
  static String count(num value) => _countFull.format(value);

  /// Compact rupees for tiles and axes: ₹950, ₹12.5K, ₹4.25L, ₹1.2Cr.
  static String inrCompact(num value) {
    final v = value.toDouble();
    final abs = v.abs();
    final sign = v < 0 ? '-' : '';
    if (abs >= 1e7) return '$sign₹${_trim(abs / 1e7)}Cr';
    if (abs >= 1e5) return '$sign₹${_trim(abs / 1e5)}L';
    if (abs >= 1e3) return '$sign₹${_trim(abs / 1e3)}K';
    return '$sign₹${abs.round()}';
  }

  /// Compact counts: 950, 12.5K, 4.25L.
  static String countCompact(num value) {
    final v = value.toDouble();
    final abs = v.abs();
    final sign = v < 0 ? '-' : '';
    if (abs >= 1e7) return '$sign${_trim(abs / 1e7)}Cr';
    if (abs >= 1e5) return '$sign${_trim(abs / 1e5)}L';
    if (abs >= 1e4) return '$sign${_trim(abs / 1e3)}K';
    return count(v.round());
  }

  static String _trim(double v) {
    final fixed = v >= 100 ? v.toStringAsFixed(0) : (v >= 10 ? v.toStringAsFixed(1) : v.toStringAsFixed(2));
    return fixed.contains('.') ? fixed.replaceFirst(RegExp(r'\.?0+$'), '') : fixed;
  }

  static String date(DateTime d) => DateFormat('d MMM yyyy').format(d);
  static String shortDate(DateTime d) => DateFormat('d MMM').format(d);
  static String monthYear(DateTime d) => DateFormat('MMMM yyyy').format(d);
  static String shortMonth(DateTime d) => DateFormat('MMM').format(d);
  static String time(DateTime d) => DateFormat('h:mm a').format(d).toLowerCase();
}
