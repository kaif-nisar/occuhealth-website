import 'dart:convert';
import '../models/user_model.dart';
import 'api_client.dart';
import 'storage_service.dart';

/// How long a sign-in lasts on this device.
class SessionPolicy {
  /// "Remember me" on: the app signs itself in again until this window closes.
  static const Duration rememberMeDuration = Duration(days: 30);

  /// "Remember me" off: one working day, never longer than the server's token.
  static const Duration standardDuration = Duration(hours: 12);

  /// A token this close to expiry is renewed (or the session ended) up front,
  /// instead of failing in the middle of the user's work.
  static const Duration tokenRenewMargin = Duration(minutes: 10);

  static String get rememberMeLabel => '${rememberMeDuration.inDays} days';
}

enum SessionState {
  /// Token verified with the server for the stored account: open the portal.
  authenticated,

  /// No usable session: show the login screen.
  signedOut,

  /// The server could not be reached, so the session could not be verified.
  /// The session is kept; the user can retry.
  unreachable,
}

class SessionResult {
  final SessionState state;
  final UserModel? user;
  final String? message;

  const SessionResult._(this.state, {this.user, this.message});

  factory SessionResult.authenticated(UserModel user) =>
      SessionResult._(SessionState.authenticated, user: user);

  factory SessionResult.signedOut([String? message]) =>
      SessionResult._(SessionState.signedOut, message: message);

  factory SessionResult.unreachable([String? message]) => SessionResult._(
        SessionState.unreachable,
        message: message ?? 'Could not reach the OccuHealth server. Check your internet connection and try again.',
      );
}

class AuthException implements Exception {
  final String message;

  /// The server was not reached (or failed itself), so the credentials were
  /// neither accepted nor rejected.
  final bool isTransient;

  AuthException(this.message, {this.isTransient = false});

  @override
  String toString() => message;
}

class AuthService {
  static const String _sessionExpiredMessage = 'Your session has expired. Please sign in again.';
  static const String _signInAgainMessage = 'Please sign in again to continue.';

  /// Signs in with the login form. Any previous session on this device is
  /// discarded first, so a new sign-in can never open someone else's portal.
  static Future<UserModel> login({
    required String loginId,
    required String password,
    bool rememberMe = false,
  }) async {
    await StorageService.clearAll();

    final user = await _authenticate(loginId, password);

    final now = DateTime.now();
    await StorageService.saveSession(SessionInfo(
      userId: user.id,
      rememberMe: rememberMe,
      startedAt: now,
      expiresAt: now.add(rememberMe ? SessionPolicy.rememberMeDuration : SessionPolicy.standardDuration),
    ));

    await StorageService.saveRememberMePreference(rememberMe);
    if (rememberMe) {
      await StorageService.saveCredentials(SavedCredentials(loginId: loginId.trim(), password: password));
      await StorageService.saveRememberedLogin(loginId);
    } else {
      await StorageService.saveRememberedLogin(null);
    }

    return user;
  }

  /// Decides, at app start, whether the stored session may open the portal.
  /// Only a token the server accepts for the stored account counts; anything
  /// else ends on the login screen (or a retry screen when offline).
  static Future<SessionResult> restoreSession() async {
    final token = await StorageService.getToken();
    final session = await StorageService.getSession();
    final cachedUser = await StorageService.getUser();

    // Incomplete, or written by an older build that kept no session window.
    if (token == null || token.isEmpty || session == null || cachedUser == null || cachedUser.id != session.userId) {
      await StorageService.clearAll();
      return SessionResult.signedOut();
    }

    final now = DateTime.now();
    if (!session.isOpenAt(now)) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_windowClosedMessage(session));
    }

    final tokenOwner = tokenUserId(token);
    if (tokenOwner != null && tokenOwner != session.userId) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_signInAgainMessage);
    }

    final tokenExpiresAt = tokenExpiry(token);
    if (tokenExpiresAt != null && !now.add(SessionPolicy.tokenRenewMargin).isBefore(tokenExpiresAt)) {
      return _renewOrEnd(session);
    }

    final response = await ApiClient.get('/api/v1/user/get-current-user', handleUnauthorized: false);
    if (response.success) {
      final profile = _profileFrom(response.data, token);
      if (profile == null || profile.id != session.userId) {
        await StorageService.clearAll();
        return SessionResult.signedOut(_signInAgainMessage);
      }
      final user = profile.withFallback(cachedUser);
      await StorageService.saveUser(user);
      return SessionResult.authenticated(user);
    }

    if (response.isClientError) return _renewOrEnd(session);
    return SessionResult.unreachable();
  }

  /// Called when the server rejects the token during use. Signs in again with
  /// the saved credentials if "Remember me" is on and its window is open.
  static Future<SessionResult> renewSession() async {
    final session = await StorageService.getSession();
    if (session == null) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_sessionExpiredMessage);
    }
    if (!session.isOpenAt(DateTime.now())) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_windowClosedMessage(session));
    }
    return _renewOrEnd(session);
  }

  /// The message for a session whose time window has closed, or null while it is open.
  static Future<String?> closedSessionMessage() async {
    final session = await StorageService.getSession();
    if (session == null) return _sessionExpiredMessage;
    if (session.isOpenAt(DateTime.now())) return null;
    return _windowClosedMessage(session);
  }

  static Future<void> endSession() => StorageService.clearAll();

  static Future<void> logout() async {
    try {
      await ApiClient.post('/api/v1/user/logout', handleUnauthorized: false);
    } catch (_) {}
    await StorageService.clearAll();
  }

  // ── Internals ────────────────────────────────────────────────────────────

  static String _windowClosedMessage(SessionInfo session) => session.rememberMe
      ? 'Your saved login (${SessionPolicy.rememberMeLabel}) has ended. Please sign in again.'
      : _sessionExpiredMessage;

  static Future<SessionResult> _renewOrEnd(SessionInfo session) async {
    if (!session.rememberMe) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_sessionExpiredMessage);
    }

    final credentials = await StorageService.readCredentials();
    if (credentials == null) {
      await StorageService.clearAll();
      return SessionResult.signedOut(_sessionExpiredMessage);
    }

    try {
      final user = await _authenticate(credentials.loginId, credentials.password);
      if (user.id != session.userId) {
        await StorageService.clearAll();
        return SessionResult.signedOut(_signInAgainMessage);
      }
      return SessionResult.authenticated(user);
    } on AuthException catch (e) {
      if (e.isTransient) return SessionResult.unreachable();
      // Password changed, account locked or removed: the saved login is useless.
      await StorageService.clearAll();
      return SessionResult.signedOut('Your saved login is no longer valid (${e.message}). Please sign in again.');
    }
  }

  /// Calls the login endpoint, stores the new token and returns the verified
  /// profile. Throws [AuthException]; stores nothing on failure.
  static Future<UserModel> _authenticate(String loginId, String password) async {
    final id = loginId.trim();
    final payload = <String, dynamic>{
      'password': password,
      if (id.contains('@')) 'email': id else 'username': id,
    };

    final response = await ApiClient.post('/api/v1/user/login-admin', body: payload, handleUnauthorized: false);

    if (!response.success) {
      throw AuthException(
        response.message ?? 'Invalid username or password',
        isTransient: !response.isClientError,
      );
    }

    final data = response.data;
    if (data is! Map<String, dynamic>) {
      throw AuthException('Invalid server response', isTransient: true);
    }

    final token = data['accessToken']?.toString() ?? data['token']?.toString();
    if (token == null || token.isEmpty) {
      throw AuthException('Authentication token missing from response', isTransient: true);
    }

    var user = UserModel.fromJson(data, token: token);
    if (user.id.isEmpty || user.role.isEmpty) {
      throw AuthException('Invalid server response', isTransient: true);
    }
    final tokenOwner = tokenUserId(token);
    if (tokenOwner != null && tokenOwner != user.id) {
      throw AuthException('Invalid server response', isTransient: true);
    }

    await StorageService.saveToken(token);

    // Hydrate the full profile (including assigned pdfFormat); keep it only if it
    // is the same account.
    final profileResponse = await ApiClient.get('/api/v1/user/get-current-user', handleUnauthorized: false);
    if (profileResponse.success) {
      final profile = _profileFrom(profileResponse.data, token);
      if (profile != null && profile.id == user.id) {
        user = profile.withFallback(user);
      }
    }

    await StorageService.saveUser(user);
    return user;
  }

  static UserModel? _profileFrom(dynamic data, String token) {
    if (data is! Map<String, dynamic>) return null;
    final user = UserModel.fromJson(data, token: token);
    // Never trust a profile we could not identify (it would carry a guessed role).
    if (user.id.isEmpty || user.role.isEmpty) return null;
    return user;
  }

  static Map<String, dynamic>? _tokenPayload(String token) {
    final parts = token.split('.');
    if (parts.length != 3) return null;
    try {
      final decoded = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))));
      return decoded is Map<String, dynamic> ? decoded : null;
    } catch (_) {
      return null;
    }
  }

  /// Expiry written in the JWT itself (not verified: only used for timing).
  static DateTime? tokenExpiry(String token) {
    final exp = _tokenPayload(token)?['exp'];
    if (exp is! num) return null;
    return DateTime.fromMillisecondsSinceEpoch((exp * 1000).round());
  }

  /// Account id the JWT was issued for.
  static String? tokenUserId(String token) {
    final id = _tokenPayload(token)?['_id']?.toString();
    return (id == null || id.isEmpty) ? null : id;
  }
}
