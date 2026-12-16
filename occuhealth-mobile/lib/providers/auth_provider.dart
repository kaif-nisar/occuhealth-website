import 'package:flutter/material.dart';
import '../models/user_model.dart';
import '../services/auth_service.dart';
import '../services/storage_service.dart';

class AuthProvider extends ChangeNotifier {
  UserModel? _user;
  bool _isLoading = false;
  String? _errorMessage;
  String? _sessionMessage;
  String? _rememberedLoginId;
  bool _rememberMe = false;

  /// Called when the session ends by itself while the user is inside the app
  /// (token rejected and not renewable, or its time window closed), so the app
  /// can return to the login screen. Wired in main.dart.
  VoidCallback? onSessionEnded;

  UserModel? get user => _user;
  bool get isAuthenticated => _user != null;
  bool get isLoading => _isLoading;
  String? get errorMessage => _errorMessage;

  /// Why the user is on the login screen (e.g. "session expired"), if not by choice.
  String? get sessionMessage => _sessionMessage;

  /// Login id to pre-fill on the login screen ("Remember me" was on last time).
  String? get rememberedLoginId => _rememberedLoginId;
  bool get rememberMe => _rememberMe;

  bool get isAdmin => _user?.isAdmin ?? false;
  bool get isFranchisee => _user?.isFranchisee ?? false;
  bool get isStaff => _user?.isStaff ?? false;
  DashboardAccess get dashboardAccess => _user?.dashboardAccess ?? DashboardAccess.restricted;
  bool get canEnterResult => _user?.canEnterResult ?? false;
  bool get canAccessReportFormat => _user?.canAccessReportFormat ?? false;

  /// Runs at app start. Opens the portal only for a session the server confirms.
  Future<SessionResult> restoreSession() async {
    _isLoading = true;
    notifyListeners();

    SessionResult result;
    try {
      result = await AuthService.restoreSession();
    } catch (_) {
      result = SessionResult.unreachable();
    }

    _user = result.state == SessionState.authenticated ? result.user : null;
    _sessionMessage = result.state == SessionState.signedOut ? result.message : null;
    await _loadLoginPrefill();
    _isLoading = false;
    notifyListeners();
    return result;
  }

  Future<void> _loadLoginPrefill() async {
    try {
      _rememberMe = await StorageService.getRememberMePreference();
      _rememberedLoginId = _rememberMe ? await StorageService.getRememberedLogin() : null;
    } catch (_) {
      _rememberMe = false;
      _rememberedLoginId = null;
    }
  }

  void setRememberMe(bool value) {
    if (_rememberMe == value) return;
    _rememberMe = value;
    notifyListeners();
  }

  Future<bool> login({
    required String loginId,
    required String password,
    required bool rememberMe,
  }) async {
    _isLoading = true;
    _errorMessage = null;
    _sessionMessage = null;
    _rememberMe = rememberMe;
    notifyListeners();

    try {
      _user = await AuthService.login(
        loginId: loginId,
        password: password,
        rememberMe: rememberMe,
      );
      _rememberedLoginId = rememberMe ? loginId.trim() : null;
      return true;
    } catch (e) {
      _user = null;
      _errorMessage = e.toString().replaceAll('Exception: ', '');
      return false;
    } finally {
      _isLoading = false;
      notifyListeners();
    }
  }

  Future<void> logout() async {
    _isLoading = true;
    notifyListeners();
    await AuthService.logout();
    _user = null;
    _errorMessage = null;
    _sessionMessage = null;
    await _loadLoginPrefill();
    _isLoading = false;
    notifyListeners();
  }

  /// [ApiClient.onUnauthorized]: the server rejected the token mid-session.
  /// Returns true when a fresh token was obtained and the request may be retried.
  Future<bool> recoverFromUnauthorized() async {
    if (_user == null) return false;

    final result = await AuthService.renewSession();
    switch (result.state) {
      case SessionState.authenticated:
        _user = result.user;
        notifyListeners();
        return true;
      case SessionState.unreachable:
        // Keep the session: the failing request shows its own network error.
        return false;
      case SessionState.signedOut:
        _endSession(result.message);
        return false;
    }
  }

  /// Called when the app returns to the foreground: a session whose time window
  /// closed while the app was in the background ends here.
  Future<void> enforceSessionWindow() async {
    if (_user == null) return;
    final message = await AuthService.closedSessionMessage();
    if (message == null || _user == null) return;
    await AuthService.endSession();
    _endSession(message);
  }

  void _endSession(String? message) {
    if (_user == null) return;
    _user = null;
    _errorMessage = null;
    _sessionMessage = message;
    notifyListeners();
    onSessionEnded?.call();
  }

  void clearMessages() {
    if (_errorMessage == null && _sessionMessage == null) return;
    _errorMessage = null;
    _sessionMessage = null;
    notifyListeners();
  }
}
