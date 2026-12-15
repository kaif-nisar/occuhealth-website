import 'package:flutter/material.dart';
import '../models/booking_model.dart';
import '../models/dashboard_models.dart';
import '../models/user_model.dart';
import '../models/wallet_model.dart';
import '../services/booking_service.dart';
import '../services/dashboard_service.dart';

/// State for the role-aware home dashboard.
///
/// * Admin accounts get the tenant-wide overview of the website admin dashboard
///   (period + scope filters, KPIs, revenue trend, top tests, franchise network,
///   subscription health) plus the latest bookings of the whole lab.
/// * Franchise portals get the website franchisee dashboard: wallet, monthly
///   target and their own bookings only.
/// * Staff (and unknown roles) get no business data at all.
class DashboardProvider extends ChangeNotifier {
  static const int recentBookingsLimit = 6;

  UserModel? _viewer;
  String _viewerKey = '';
  // Bumped on every account switch; responses from an older epoch are discarded.
  int _viewerEpoch = 0;

  // Per-section request counters so a newer request always wins.
  int _overviewRequest = 0;
  int _franchiseRequest = 0;
  int _subscriptionRequest = 0;
  int _recentRequest = 0;
  int _walletRequest = 0;
  int _targetRequest = 0;

  // Admin filters (defaults match the website: One Month, All Data).
  DashboardPeriod _period = DashboardPeriod.oneMonth;
  DateTimeRange? _customRange;
  DashboardScope _scope = DashboardScope.all;
  DashboardRange _activeRange = DashboardRange.resolve(DashboardPeriod.oneMonth);

  AdminDashboardData? _overview;
  String? _overviewError;
  bool _isOverviewLoading = false;
  bool _isFranchisePageLoading = false;

  SubscriptionInfo? _subscription;
  String? _subscriptionError;
  bool _isSubscriptionLoading = false;

  WalletModel? _wallet;
  String? _walletError;
  bool _isWalletLoading = false;

  MonthlyTarget? _target;
  String? _targetError;
  bool _isTargetLoading = false;

  List<BookingModel> _recentBookings = [];
  BookingsSummary _bookingSummary = BookingsSummary();
  int _bookingTotal = 0;
  String? _recentError;
  bool _isRecentLoading = false;
  bool _hasRecentData = false;

  DateTime? _lastSyncedAt;

  // ── Getters ──────────────────────────────────────────────────────────────
  DashboardAccess get access => _viewer?.dashboardAccess ?? DashboardAccess.restricted;

  DashboardPeriod get period => _period;
  DateTimeRange? get customRange => _customRange;
  DashboardScope get scope => _scope;
  DashboardRange get activeRange => _activeRange;

  AdminDashboardData? get overview => _overview;
  String? get overviewError => _overviewError;
  bool get isOverviewLoading => _isOverviewLoading;
  bool get isFranchisePageLoading => _isFranchisePageLoading;

  SubscriptionInfo? get subscription => _subscription;
  String? get subscriptionError => _subscriptionError;
  bool get isSubscriptionLoading => _isSubscriptionLoading;

  WalletModel? get wallet => _wallet;
  String? get walletError => _walletError;
  bool get isWalletLoading => _isWalletLoading;

  MonthlyTarget? get target => _target;
  String? get targetError => _targetError;
  bool get isTargetLoading => _isTargetLoading;

  List<BookingModel> get recentBookings => _recentBookings;
  BookingsSummary get bookingSummary => _bookingSummary;
  int get bookingTotal => _bookingTotal;
  String? get recentError => _recentError;
  bool get isRecentLoading => _isRecentLoading;
  bool get hasRecentData => _hasRecentData;

  DateTime? get lastSyncedAt => _lastSyncedAt;

  bool get isBusy =>
      _isOverviewLoading ||
      _isSubscriptionLoading ||
      _isWalletLoading ||
      _isTargetLoading ||
      _isRecentLoading ||
      _isFranchisePageLoading;

  // ── Account binding ──────────────────────────────────────────────────────

  /// Called by the ChangeNotifierProxyProvider whenever AuthProvider changes.
  /// A different account (or logout) wipes everything loaded for the previous one.
  /// Runs during the provider's update, so it must not notify listeners.
  void updateViewer(UserModel? user) {
    final key = user == null ? '' : '${user.id}|${user.role}|${user.parentUserId ?? ''}';
    if (key == _viewerKey) return;
    _viewerKey = key;
    _viewer = user;
    _viewerEpoch++;

    _period = DashboardPeriod.oneMonth;
    _customRange = null;
    _scope = DashboardScope.all;
    _activeRange = DashboardRange.resolve(DashboardPeriod.oneMonth);

    _overview = null;
    _overviewError = null;
    _isOverviewLoading = false;
    _isFranchisePageLoading = false;
    _subscription = null;
    _subscriptionError = null;
    _isSubscriptionLoading = false;
    _wallet = null;
    _walletError = null;
    _isWalletLoading = false;
    _target = null;
    _targetError = null;
    _isTargetLoading = false;
    _recentBookings = [];
    _bookingSummary = BookingsSummary();
    _bookingTotal = 0;
    _recentError = null;
    _isRecentLoading = false;
    _hasRecentData = false;
    _lastSyncedAt = null;
  }

  // ── Loading ──────────────────────────────────────────────────────────────

  /// Loads everything the current account is allowed to see.
  Future<void> load() async {
    final viewer = _viewer;
    if (viewer == null || viewer.id.isEmpty) return;

    switch (viewer.dashboardAccess) {
      case DashboardAccess.admin:
        await Future.wait([
          _loadOverview(),
          _loadSubscription(),
          _loadRecentBookings(viewer),
        ]);
        break;
      case DashboardAccess.franchisee:
        await Future.wait([
          _loadWallet(),
          _loadTarget(),
          _loadRecentBookings(viewer),
        ]);
        break;
      case DashboardAccess.restricted:
        // Staff dashboards intentionally load no business data.
        break;
    }
  }

  void setPeriod(DashboardPeriod value) {
    if (value == DashboardPeriod.custom) return; // use setCustomRange
    if (value == _period && _customRange == null) {
      _loadOverview(); // re-tapping the active preset refreshes to "now"
      return;
    }
    _period = value;
    _customRange = null;
    _loadOverview();
  }

  void setCustomRange(DateTimeRange range) {
    _period = DashboardPeriod.custom;
    _customRange = range;
    _loadOverview();
  }

  void setScope(DashboardScope value) {
    if (value == _scope) return;
    _scope = value;
    _loadOverview();
  }

  Future<void> changeFranchisePage(int delta) async {
    final current = _overview;
    if (current == null || access != DashboardAccess.admin) return;
    final targetPage = current.franchisePage + delta;
    if (targetPage < 1 || targetPage > current.franchiseTotalPages) return;

    final epoch = _viewerEpoch;
    final request = ++_franchiseRequest;
    _isFranchisePageLoading = true;
    notifyListeners();

    try {
      final page = await DashboardService.fetchAdminOverview(
        range: _activeRange,
        scope: _scope,
        franchisePage: targetPage,
      );
      if (epoch != _viewerEpoch || request != _franchiseRequest) return;
      final latest = _overview;
      if (latest != null) _overview = latest.withFranchisePage(page);
    } catch (e) {
      if (epoch != _viewerEpoch || request != _franchiseRequest) return;
      _overviewError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _franchiseRequest) {
        _isFranchisePageLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _loadOverview() async {
    if (access != DashboardAccess.admin) return;
    final epoch = _viewerEpoch;
    final request = ++_overviewRequest;
    // A new overview resets the franchise list to page 1 (as the website does),
    // so any in-flight page change is now stale.
    _franchiseRequest++;
    _isFranchisePageLoading = false;

    _activeRange = DashboardRange.resolve(
      _period,
      customStart: _customRange?.start,
      customEnd: _customRange?.end,
    );
    _isOverviewLoading = true;
    _overviewError = null;
    notifyListeners();

    try {
      final data = await DashboardService.fetchAdminOverview(range: _activeRange, scope: _scope);
      if (epoch != _viewerEpoch || request != _overviewRequest) return;
      _overview = data;
      _lastSyncedAt = DateTime.now();
    } catch (e) {
      if (epoch != _viewerEpoch || request != _overviewRequest) return;
      _overviewError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _overviewRequest) {
        _isOverviewLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _loadSubscription() async {
    final epoch = _viewerEpoch;
    final request = ++_subscriptionRequest;
    _isSubscriptionLoading = true;
    _subscriptionError = null;
    notifyListeners();

    try {
      final data = await DashboardService.fetchSubscription();
      if (epoch != _viewerEpoch || request != _subscriptionRequest) return;
      _subscription = data;
    } catch (e) {
      if (epoch != _viewerEpoch || request != _subscriptionRequest) return;
      _subscriptionError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _subscriptionRequest) {
        _isSubscriptionLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _loadWallet() async {
    final epoch = _viewerEpoch;
    final request = ++_walletRequest;
    _isWalletLoading = true;
    _walletError = null;
    notifyListeners();

    try {
      final data = await DashboardService.fetchWallet();
      if (epoch != _viewerEpoch || request != _walletRequest) return;
      _wallet = data;
    } catch (e) {
      if (epoch != _viewerEpoch || request != _walletRequest) return;
      _walletError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _walletRequest) {
        _isWalletLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _loadTarget() async {
    final epoch = _viewerEpoch;
    final request = ++_targetRequest;
    _isTargetLoading = true;
    _targetError = null;
    notifyListeners();

    try {
      final data = await DashboardService.fetchCurrentTarget();
      if (epoch != _viewerEpoch || request != _targetRequest) return;
      _target = data;
    } catch (e) {
      if (epoch != _viewerEpoch || request != _targetRequest) return;
      _targetError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _targetRequest) {
        _isTargetLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _loadRecentBookings(UserModel viewer) async {
    final epoch = _viewerEpoch;
    final request = ++_recentRequest;
    _isRecentLoading = true;
    _recentError = null;
    notifyListeners();

    try {
      final result = await BookingService.listBookings(
        page: 1,
        limit: recentBookingsLimit,
        // Admin: whole tenant. Franchise portals: pinned to their own bookings.
        hierarchyUserId: viewer.isAdmin ? null : viewer.bookingActorId,
        allowTenantFallback: viewer.isAdmin,
      );
      if (epoch != _viewerEpoch || request != _recentRequest) return;
      _recentBookings = result.bookings;
      _bookingSummary = result.summary;
      _bookingTotal = result.total;
      _hasRecentData = true;
      _lastSyncedAt = DateTime.now();
    } catch (e) {
      if (epoch != _viewerEpoch || request != _recentRequest) return;
      _recentError = _cleanError(e);
    } finally {
      if (epoch == _viewerEpoch && request == _recentRequest) {
        _isRecentLoading = false;
        notifyListeners();
      }
    }
  }

  static String _cleanError(Object e) => e.toString().replaceAll('Exception: ', '').trim();
}
