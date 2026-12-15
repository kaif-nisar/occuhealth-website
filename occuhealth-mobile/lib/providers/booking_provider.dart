import 'package:flutter/material.dart';
import '../models/booking_model.dart';
import '../models/user_model.dart';
import '../services/booking_service.dart';

class BookingProvider extends ChangeNotifier {
  // The signed-in account (injected from AuthProvider). Decides whose bookings may be listed.
  UserModel? _viewer;
  String _viewerKey = '';
  // Incremented on every fetch and every account switch; stale responses are dropped.
  int _requestGeneration = 0;

  List<BookingModel> _bookings = [];
  BookingsSummary _summary = BookingsSummary();

  bool _isLoading = false;
  String? _errorMessage;

  int _page = 1;
  int _limit = 20;
  int _total = 0;
  int _totalPages = 1;

  // Filter states
  String _searchQuery = '';
  String _patientName = '';
  String _mobileNumber = '';
  String _statusFilter = '';
  String? _startDate;
  String? _endDate;
  String? _hierarchyUserId;
  String _sortBy = 'latest';
  String _sortOrder = 'desc';

  // Getters
  List<BookingModel> get bookings => _bookings;
  BookingsSummary get summary => _summary;
  bool get isLoading => _isLoading;
  String? get errorMessage => _errorMessage;
  int get page => _page;
  int get limit => _limit;
  int get total => _total;
  int get totalPages => _totalPages;

  String get searchQuery => _searchQuery;
  String get patientName => _patientName;
  String get mobileNumber => _mobileNumber;
  String get statusFilter => _statusFilter;
  String? get startDate => _startDate;
  String? get endDate => _endDate;
  String? get hierarchyUserId => _hierarchyUserId;
  String get sortBy => _sortBy;
  String get sortOrder => _sortOrder;

  bool get hasActiveFilters =>
      _searchQuery.isNotEmpty ||
      _patientName.isNotEmpty ||
      _mobileNumber.isNotEmpty ||
      _statusFilter.isNotEmpty ||
      _startDate != null ||
      _endDate != null ||
      _hierarchyUserId != null;

  /// Called by the ChangeNotifierProxyProvider whenever AuthProvider changes.
  /// When the account changes (logout, or a different login) everything cached for
  /// the previous account is wiped so it can never be shown to the next one.
  /// Runs during the provider's update, so it must not notify listeners.
  void updateViewer(UserModel? user) {
    final key = user == null ? '' : '${user.id}|${user.role}|${user.parentUserId ?? ''}';
    if (key == _viewerKey) return;
    _viewerKey = key;
    _viewer = user;
    _requestGeneration++;
    _bookings = [];
    _summary = BookingsSummary();
    _total = 0;
    _totalPages = 1;
    _isLoading = false;
    _errorMessage = null;
    _resetFilterState();
  }

  /// Admin actors list the whole tenant (optionally narrowed by the hierarchy filter).
  /// Everyone else is pinned to their own portal's bookings: the server enforces it
  /// too, and the client never asks for more.
  String? get _effectiveHierarchyUserId {
    final viewer = _viewer;
    if (viewer == null) return null;
    return viewer.isAdmin ? _hierarchyUserId : viewer.bookingActorId;
  }

  Future<void> fetchBookings({bool refresh = false}) async {
    if (refresh) {
      _page = 1;
    }

    final viewer = _viewer;
    final requestId = ++_requestGeneration;

    if (viewer == null || viewer.id.isEmpty) {
      _bookings = [];
      _summary = BookingsSummary();
      _total = 0;
      _totalPages = 1;
      _isLoading = false;
      _errorMessage = 'Your session has expired. Please sign in again.';
      notifyListeners();
      return;
    }

    _isLoading = true;
    _errorMessage = null;
    notifyListeners();

    try {
      final result = await BookingService.listBookings(
        page: _page,
        limit: _limit,
        status: _statusFilter,
        bookingOrBarcode: _searchQuery,
        patientName: _patientName,
        mobileNumber: _mobileNumber,
        startDate: _startDate,
        endDate: _endDate,
        hierarchyUserId: _effectiveHierarchyUserId,
        sortBy: _sortBy,
        sortOrder: _sortOrder,
        allowTenantFallback: viewer.isAdmin,
      );
      if (requestId != _requestGeneration) return;

      _bookings = result.bookings;
      _total = result.total;
      _page = result.page;
      _totalPages = result.totalPages;
      _summary = result.summary;
    } catch (e) {
      if (requestId != _requestGeneration) return;
      _errorMessage = e.toString().replaceAll('Exception: ', '');
    } finally {
      if (requestId == _requestGeneration) {
        _isLoading = false;
        notifyListeners();
      }
    }
  }

  void setSearchQuery(String query) {
    _searchQuery = query;
    _page = 1;
    fetchBookings();
  }

  void setPatientName(String name) {
    _patientName = name;
  }

  void setMobileNumber(String mobile) {
    _mobileNumber = mobile;
  }

  void setStatusFilter(String status) {
    _statusFilter = status;
    _page = 1;
    fetchBookings();
  }

  void setDateRange(String? start, String? end) {
    _startDate = start;
    _endDate = end;
    _page = 1;
    fetchBookings();
  }

  void setHierarchyUser(String? userId) {
    _hierarchyUserId = userId;
    _page = 1;
    fetchBookings();
  }

  void setSort(String field, String order) {
    _sortBy = field;
    _sortOrder = order;
    _page = 1;
    fetchBookings();
  }

  void _resetFilterState() {
    _searchQuery = '';
    _patientName = '';
    _mobileNumber = '';
    _statusFilter = '';
    _startDate = null;
    _endDate = null;
    _hierarchyUserId = null;
    _sortBy = 'latest';
    _sortOrder = 'desc';
    _page = 1;
  }

  void clearFilters() {
    _resetFilterState();
    fetchBookings();
  }

  void nextPage() {
    if (_page < _totalPages) {
      _page++;
      fetchBookings();
    }
  }

  void previousPage() {
    if (_page > 1) {
      _page--;
      fetchBookings();
    }
  }
}

