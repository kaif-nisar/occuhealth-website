import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../models/user_model.dart';

/// The signed-in session's time window. The app only trusts a stored token while
/// this window is open and the token belongs to [userId].
class SessionInfo {
  final String userId;
  final bool rememberMe;
  final DateTime startedAt;
  final DateTime expiresAt;

  const SessionInfo({
    required this.userId,
    required this.rememberMe,
    required this.startedAt,
    required this.expiresAt,
  });

  bool isOpenAt(DateTime now) => now.isBefore(expiresAt);

  Map<String, dynamic> toJson() => {
        'userId': userId,
        'rememberMe': rememberMe,
        'startedAt': startedAt.millisecondsSinceEpoch,
        'expiresAt': expiresAt.millisecondsSinceEpoch,
      };

  static SessionInfo? fromJson(dynamic json) {
    if (json is! Map) return null;
    final userId = json['userId']?.toString() ?? '';
    final startedAt = json['startedAt'];
    final expiresAt = json['expiresAt'];
    if (userId.isEmpty || startedAt is! int || expiresAt is! int) return null;
    return SessionInfo(
      userId: userId,
      rememberMe: json['rememberMe'] == true,
      startedAt: DateTime.fromMillisecondsSinceEpoch(startedAt),
      expiresAt: DateTime.fromMillisecondsSinceEpoch(expiresAt),
    );
  }
}

/// Login details kept (encrypted) only while "Remember me" is on, so the app can
/// sign in again by itself when the server's short-lived access token expires.
class SavedCredentials {
  final String loginId;
  final String password;

  const SavedCredentials({required this.loginId, required this.password});
}

class StorageService {
  static const String _tokenKey = '@occuhealth_token';
  static const String _userKey = '@occuhealth_user';
  static const String _sessionKey = '@occuhealth_session';
  static const String _serverUrlKey = '@occuhealth_server_url';
  static const String _rememberedLoginKey = '@occuhealth_remembered_login';
  static const String _rememberMePrefKey = '@occuhealth_remember_me_pref';
  static const String defaultBaseUrl = 'https://occuhealth.in';

  // Encrypted storage (Android Keystore / iOS Keychain) for the password.
  static const String _secureLoginIdKey = 'occuhealth.login_id';
  static const String _securePasswordKey = 'occuhealth.password';
  static const FlutterSecureStorage _secure = FlutterSecureStorage();

  static Future<void> saveToken(String token) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_tokenKey, token);
  }

  static Future<String?> getToken() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_tokenKey);
  }

  static Future<void> saveUser(UserModel user) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_userKey, jsonEncode(user.toJson()));
  }

  static Future<UserModel?> getUser() async {
    final prefs = await SharedPreferences.getInstance();
    final str = prefs.getString(_userKey);
    if (str == null || str.isEmpty) return null;
    try {
      final map = jsonDecode(str);
      // Records saved by older builds stored the creator's role as the user's role,
      // so they cannot be trusted for access decisions: drop them and re-authenticate.
      if (map is! Map<String, dynamic> || map['schemaVersion'] != UserModel.storageSchemaVersion) {
        await prefs.remove(_userKey);
        return null;
      }
      final user = UserModel.fromJson(map);
      return user.id.isEmpty ? null : user;
    } catch (_) {
      return null;
    }
  }

  // ── Session window ───────────────────────────────────────────────────────

  static Future<void> saveSession(SessionInfo session) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_sessionKey, jsonEncode(session.toJson()));
  }

  static Future<SessionInfo?> getSession() async {
    final prefs = await SharedPreferences.getInstance();
    final str = prefs.getString(_sessionKey);
    if (str == null || str.isEmpty) return null;
    try {
      return SessionInfo.fromJson(jsonDecode(str));
    } catch (_) {
      return null;
    }
  }

  // ── Remember me ──────────────────────────────────────────────────────────

  /// Returns false when the device could not store them securely.
  static Future<bool> saveCredentials(SavedCredentials credentials) async {
    try {
      await _secure.write(key: _secureLoginIdKey, value: credentials.loginId);
      await _secure.write(key: _securePasswordKey, value: credentials.password);
      return true;
    } catch (_) {
      await clearCredentials();
      return false;
    }
  }

  static Future<SavedCredentials?> readCredentials() async {
    try {
      final loginId = await _secure.read(key: _secureLoginIdKey);
      final password = await _secure.read(key: _securePasswordKey);
      if (loginId == null || loginId.isEmpty || password == null || password.isEmpty) return null;
      return SavedCredentials(loginId: loginId, password: password);
    } catch (_) {
      // Unreadable (e.g. keystore reset after a backup restore): forget it.
      await clearCredentials();
      return null;
    }
  }

  static Future<void> clearCredentials() async {
    try {
      await _secure.delete(key: _secureLoginIdKey);
      await _secure.delete(key: _securePasswordKey);
    } catch (_) {}
  }

  /// Username / email shown pre-filled on the login screen (never the password).
  static Future<void> saveRememberedLogin(String? loginId) async {
    final prefs = await SharedPreferences.getInstance();
    if (loginId == null || loginId.trim().isEmpty) {
      await prefs.remove(_rememberedLoginKey);
    } else {
      await prefs.setString(_rememberedLoginKey, loginId.trim());
    }
  }

  static Future<String?> getRememberedLogin() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_rememberedLoginKey);
  }

  static Future<void> saveRememberMePreference(bool value) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_rememberMePrefKey, value);
  }

  static Future<bool> getRememberMePreference() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_rememberMePrefKey) ?? false;
  }

  // ── Server URL ───────────────────────────────────────────────────────────

  static Future<void> saveServerUrl(String url) async {
    final prefs = await SharedPreferences.getInstance();
    String cleanUrl = url.trim().replaceAll(RegExp(r'/+$'), '');
    await prefs.setString(_serverUrlKey, cleanUrl);
  }

  static String get effectiveDefaultBaseUrl {
    if (kIsWeb) {
      final host = Uri.base.host;
      final isLocalHost = host == 'localhost' ||
          host == '127.0.0.1' ||
          host.startsWith('192.168.') ||
          host.startsWith('10.') ||
          host.startsWith('172.');
      if (isLocalHost && Uri.base.port == 8080) {
        return 'http://$host:3005';
      }
    }
    return defaultBaseUrl;
  }

  static Future<String> getServerUrl() async {
    final prefs = await SharedPreferences.getInstance();
    final url = prefs.getString(_serverUrlKey);
    if (url != null && url.isNotEmpty) {
      final clean = url.trim().replaceAll(RegExp(r'/+$'), '');
      if (clean == defaultBaseUrl) {
        return effectiveDefaultBaseUrl;
      }
      return clean;
    }
    return effectiveDefaultBaseUrl;
  }

  // ── Clearing ─────────────────────────────────────────────────────────────

  /// Forgets the signed-in session (token, profile, time window). Keeps the
  /// server URL and the pre-filled login id.
  static Future<void> clearSession() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_tokenKey);
    await prefs.remove(_userKey);
    await prefs.remove(_sessionKey);
  }

  /// Session plus saved password: nothing can sign this device in again.
  static Future<void> clearAll() async {
    await clearSession();
    await clearCredentials();
  }
}
