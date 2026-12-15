// Models behind the role-aware home dashboard. The admin shapes mirror
// `/api/v1/user/get-booking-for-dashboard` and `/check-subscription` (used by the
// website admin dashboard); the franchisee shapes mirror the website franchisee
// dashboard (`/target/targets/current`).

double _toDouble(dynamic value) => double.tryParse(value?.toString() ?? '') ?? 0.0;
int _toInt(dynamic value) => int.tryParse(value?.toString() ?? '') ?? _toDouble(value).round();

DateTime? _toDate(dynamic value) {
  if (value == null) return null;
  final text = value.toString().trim();
  if (text.isEmpty) return null;
  return DateTime.tryParse(text)?.toLocal();
}

String? _toText(dynamic value) {
  if (value == null) return null;
  final text = value.toString().trim();
  return text.isEmpty ? null : text;
}

/// Date presets offered above the admin overview (same set as the website).
enum DashboardPeriod {
  today('Today'),
  yesterday('Yesterday'),
  last7Days('7 Days'),
  oneMonth('1 Month'),
  sixMonths('6 Months'),
  oneYear('1 Year'),
  fiveYears('5 Years'),
  allTime('All Time'),
  custom('Custom');

  const DashboardPeriod(this.label);
  final String label;
}

/// Data scope toggle on the admin overview.
enum DashboardScope {
  all('all', 'All Data'),
  self('self', 'Self');

  const DashboardScope(this.apiValue, this.label);
  final String apiValue;
  final String label;
}

/// A resolved reporting window. [start] is null for "All Time".
class DashboardRange {
  final DashboardPeriod period;
  final DateTime? start;
  final DateTime end;

  const DashboardRange({required this.period, required this.start, required this.end});

  static DateTime _startOfDay(DateTime d) => DateTime(d.year, d.month, d.day);
  static DateTime _endOfDay(DateTime d) => DateTime(d.year, d.month, d.day, 23, 59, 59, 999);
  static bool _isSameDay(DateTime a, DateTime b) => a.year == b.year && a.month == b.month && a.day == b.day;

  /// Same rules as `computePeriodRange()` on the website dashboard: windows that
  /// include today end at "now"; past days end at 23:59:59.999.
  factory DashboardRange.resolve(
    DashboardPeriod period, {
    DateTime? customStart,
    DateTime? customEnd,
    DateTime? now,
  }) {
    final current = now ?? DateTime.now();
    switch (period) {
      case DashboardPeriod.today:
        return DashboardRange(period: period, start: _startOfDay(current), end: current);
      case DashboardPeriod.yesterday:
        final y = current.subtract(const Duration(days: 1));
        return DashboardRange(period: period, start: _startOfDay(y), end: _endOfDay(y));
      case DashboardPeriod.last7Days:
        return DashboardRange(
          period: period,
          start: _startOfDay(DateTime(current.year, current.month, current.day - 6)),
          end: current,
        );
      case DashboardPeriod.oneMonth:
        return DashboardRange(
          period: period,
          start: _startOfDay(DateTime(current.year, current.month - 1, current.day)),
          end: current,
        );
      case DashboardPeriod.sixMonths:
        return DashboardRange(
          period: period,
          start: _startOfDay(DateTime(current.year, current.month - 6, current.day)),
          end: current,
        );
      case DashboardPeriod.oneYear:
        return DashboardRange(
          period: period,
          start: _startOfDay(DateTime(current.year - 1, current.month, current.day)),
          end: current,
        );
      case DashboardPeriod.fiveYears:
        return DashboardRange(
          period: period,
          start: _startOfDay(DateTime(current.year - 5, current.month, current.day)),
          end: current,
        );
      case DashboardPeriod.allTime:
        return DashboardRange(period: period, start: null, end: current);
      case DashboardPeriod.custom:
        final start = customStart != null ? _startOfDay(customStart) : null;
        final endDay = customEnd ?? current;
        final end = _isSameDay(endDay, current) ? current : _endOfDay(endDay);
        return DashboardRange(period: period, start: start, end: end);
    }
  }

  int? get spanInDays => start == null ? null : end.difference(start!).inDays + 1;
}

class LabeledValue {
  final String label;
  final double value;
  const LabeledValue(this.label, this.value);
}

class FranchiseeSummary {
  final String id;
  final String fullName;
  final String? address;
  final String? phone;
  final String? email;
  final bool isActive;

  FranchiseeSummary({
    required this.id,
    required this.fullName,
    this.address,
    this.phone,
    this.email,
    required this.isActive,
  });

  factory FranchiseeSummary.fromJson(Map<String, dynamic> json) {
    return FranchiseeSummary(
      id: json['_id']?.toString() ?? '',
      fullName: _toText(json['fullName']) ?? 'Unnamed franchise',
      address: _toText(json['address']),
      phone: _toText(json['phoneNo']),
      email: _toText(json['email']),
      isActive: json['isActive'] == true,
    );
  }
}

class AdminDashboardData {
  final String scope;
  final int totalBookings;
  final double totalRevenue;
  final int pendingTests;
  final int activeFranchises;
  final List<LabeledValue> monthlyRevenue; // labels: YYYY-MM
  final List<LabeledValue> dailyRevenue; // labels: YYYY-MM-DD
  final List<LabeledValue> topTests;
  final List<FranchiseeSummary> franchisees;
  final int franchisePage;
  final int franchiseTotalPages;
  final int franchiseTotal;

  AdminDashboardData({
    required this.scope,
    required this.totalBookings,
    required this.totalRevenue,
    required this.pendingTests,
    required this.activeFranchises,
    required this.monthlyRevenue,
    required this.dailyRevenue,
    required this.topTests,
    required this.franchisees,
    required this.franchisePage,
    required this.franchiseTotalPages,
    required this.franchiseTotal,
  });

  static List<LabeledValue> _series(dynamic raw) {
    if (raw is! Map) return const [];
    final labels = raw['labels'] is List ? raw['labels'] as List : const [];
    final data = raw['data'] is List ? raw['data'] as List : const [];
    final count = labels.length < data.length ? labels.length : data.length;
    return [
      for (var i = 0; i < count; i++)
        LabeledValue(labels[i]?.toString() ?? '', _toDouble(data[i])),
    ];
  }

  factory AdminDashboardData.fromJson(Map<String, dynamic> json) {
    final stats = json['stats'] is Map ? json['stats'] as Map : const {};
    final charts = json['charts'] is Map ? json['charts'] as Map : const {};
    final pagination = json['franchisePagination'] is Map ? json['franchisePagination'] as Map : const {};
    final franchisees = json['franchisees'] is List
        ? (json['franchisees'] as List)
            .whereType<Map<String, dynamic>>()
            .map(FranchiseeSummary.fromJson)
            .toList()
        : <FranchiseeSummary>[];
    final totalPages = _toInt(pagination['totalPages']);

    return AdminDashboardData(
      scope: _toText(json['scope']) ?? 'all',
      totalBookings: _toInt(stats['totalBookings']),
      totalRevenue: _toDouble(stats['totalRevenue']),
      pendingTests: _toInt(stats['pendingTests']),
      activeFranchises: _toInt(stats['activeFranchises']),
      monthlyRevenue: _series(charts['monthlyRevenue']),
      dailyRevenue: _series(charts['dailyRevenue']),
      topTests: _series(charts['topTests']),
      franchisees: franchisees,
      franchisePage: _toInt(pagination['page']) < 1 ? 1 : _toInt(pagination['page']),
      franchiseTotalPages: totalPages < 1 ? 1 : totalPages,
      franchiseTotal: _toInt(pagination['total']),
    );
  }

  AdminDashboardData withFranchisePage(AdminDashboardData other) {
    return AdminDashboardData(
      scope: scope,
      totalBookings: totalBookings,
      totalRevenue: totalRevenue,
      pendingTests: pendingTests,
      activeFranchises: activeFranchises,
      monthlyRevenue: monthlyRevenue,
      dailyRevenue: dailyRevenue,
      topTests: topTests,
      franchisees: other.franchisees,
      franchisePage: other.franchisePage,
      franchiseTotalPages: other.franchiseTotalPages,
      franchiseTotal: other.franchiseTotal,
    );
  }

  /// Month-over-month revenue change in percent, as shown on the website's revenue
  /// tile. Null when there are not two months to compare.
  int? get revenueDeltaPercent {
    if (monthlyRevenue.length < 2) return null;
    final last = monthlyRevenue[monthlyRevenue.length - 1].value;
    final previous = monthlyRevenue[monthlyRevenue.length - 2].value;
    if (previous == 0) return null;
    return (((last - previous) / previous) * 100).round();
  }
}

class SubscriptionInfo {
  final String status; // active | inactive | expired
  final bool isActive;
  final String? planDuration;
  final String? planLayer;
  final DateTime? startDate;
  final DateTime? endDate;
  final DateTime? effectiveEndDate;
  final String? paymentStatus;
  final String? tenantName;
  final String? message;

  SubscriptionInfo({
    required this.status,
    required this.isActive,
    this.planDuration,
    this.planLayer,
    this.startDate,
    this.endDate,
    this.effectiveEndDate,
    this.paymentStatus,
    this.tenantName,
    this.message,
  });

  factory SubscriptionInfo.fromJson(Map<String, dynamic> json) {
    final sub = json['subscription'] is Map ? json['subscription'] as Map : const {};
    return SubscriptionInfo(
      status: (_toText(json['status']) ?? 'unknown').toLowerCase(),
      isActive: json['isActive'] == true,
      planDuration: _toText(sub['planType']) ?? _toText(sub['planDuration']),
      planLayer: _toText(sub['planLayer']),
      startDate: _toDate(sub['startDate']),
      endDate: _toDate(sub['endDate']),
      effectiveEndDate: _toDate(sub['effectiveEndDate']),
      paymentStatus: _toText(sub['paymentStatus']),
      tenantName: _toText(json['tenantName']),
      message: _toText(json['message']),
    );
  }

  DateTime? get validUntil => effectiveEndDate ?? endDate;

  int? get remainingDays {
    final until = validUntil;
    if (until == null) return null;
    final ms = until.difference(DateTime.now()).inMilliseconds;
    if (ms <= 0) return 0;
    return (ms / Duration.millisecondsPerDay).ceil();
  }

  String get planLabel {
    final parts = [planDuration, planLayer].whereType<String>().toList();
    return parts.isEmpty ? 'Not set' : parts.join(' · ');
  }
}

class MonthlyTarget {
  final String month; // YYYY-MM
  final double amount;
  final double achieved;

  MonthlyTarget({required this.month, required this.amount, required this.achieved});

  factory MonthlyTarget.fromJson(Map<String, dynamic> json) {
    final data = json['data'] is Map ? json['data'] as Map : json;
    final fallbackMonth = DateTime.now().toIso8601String().substring(0, 7);
    return MonthlyTarget(
      month: _toText(data['month']) ?? fallbackMonth,
      amount: _toDouble(data['amount']),
      achieved: _toDouble(data['achieved']),
    );
  }

  /// Progress in percent (unclamped), same formula as the website dashboard.
  double get progressPercent {
    if (amount > 0) return (achieved / amount) * 100;
    return achieved > 0 ? 100 : 0;
  }

  DateTime? get monthDate {
    final parts = month.split('-');
    if (parts.length < 2) return null;
    final y = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    if (y == null || m == null) return null;
    return DateTime(y, m);
  }
}
