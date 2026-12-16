import 'dart:convert';
import 'dart:io';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:occuhealth_mobile/models/user_model.dart';
import 'package:occuhealth_mobile/services/api_client.dart';
import 'package:occuhealth_mobile/services/auth_service.dart';
import 'package:occuhealth_mobile/services/storage_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

String _b64(Map<String, dynamic> json) => base64Url.encode(utf8.encode(jsonEncode(json))).replaceAll('=', '');

String makeJwt(String userId, DateTime expiresAt) {
  final header = _b64({'alg': 'HS256', 'typ': 'JWT'});
  final payload = _b64({'_id': userId, 'role': 'franchisee', 'exp': expiresAt.millisecondsSinceEpoch ~/ 1000});
  return '$header.$payload.signature';
}

/// Minimal stand-in for the OccuHealth API.
class FakeServer {
  final Map<String, String> passwords = {'ravi': 'secret'};
  final Map<String, String> ids = {'ravi': 'u1'};
  final Set<String> validTokens = {};
  bool offline = false;
  int loginCalls = 0;
  int walletCalls = 0;

  String issueToken(String userId, {Duration life = const Duration(days: 1)}) {
    final token = makeJwt(userId, DateTime.now().add(life));
    validTokens.add(token);
    return token;
  }

  MockClient get client => MockClient((request) async {
        if (offline) throw const SocketException('offline');
        final path = request.url.path;
        final auth = request.headers['Authorization']?.replaceFirst('Bearer ', '');
        final authorised = auth != null && validTokens.contains(auth);

        if (path == '/api/v1/user/login-admin') {
          loginCalls++;
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          final username = body['username'] ?? body['email'];
          if (passwords[username] != body['password']) {
            return http.Response(jsonEncode({'success': false, 'message': 'Invalid credentials'}), 401);
          }
          final id = ids[username]!;
          return http.Response(
            jsonEncode({
              'accessToken': issueToken(id),
              'userData': {'_id': id, 'username': username, 'fullName': 'Ravi Lab', 'role': 'admin', 'myrole': 'franchisee'},
            }),
            200,
          );
        }
        if (!authorised) {
          return http.Response(jsonEncode({'message': 'Invalid access token'}), 401);
        }
        if (path == '/api/v1/user/get-current-user') {
          final id = AuthService.tokenUserId(auth)!;
          return http.Response(
            jsonEncode({
              'statusCode': 200,
              'data': {'_id': id, 'username': 'ravi', 'fullName': 'Ravi Lab', 'role': 'franchisee'},
            }),
            200,
          );
        }
        if (path == '/api/v1/user/get-wallet-balance') {
          walletCalls++;
          return http.Response(jsonEncode({'balance': 10}), 200);
        }
        if (path == '/api/v1/user/logout') return http.Response('{}', 200);
        return http.Response('{}', 404);
      });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late FakeServer server;
  Future<T> withServer<T>(Future<T> Function() body) => http.runWithClient(body, () => server.client);

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    FlutterSecureStorage.setMockInitialValues({});
    server = FakeServer();
    ApiClient.onUnauthorized = null;
  });

  Future<void> storeSession({
    required String token,
    required bool rememberMe,
    String userId = 'u1',
    DateTime? expiresAt,
    bool withCredentials = true,
  }) async {
    await StorageService.saveToken(token);
    await StorageService.saveUser(UserModel(id: userId, username: 'ravi', fullName: 'Ravi Lab', email: '', role: 'franchisee'));
    await StorageService.saveSession(SessionInfo(
      userId: userId,
      rememberMe: rememberMe,
      startedAt: DateTime.now().subtract(const Duration(days: 2)),
      expiresAt: expiresAt ?? DateTime.now().add(const Duration(days: 20)),
    ));
    if (rememberMe && withCredentials) {
      await StorageService.saveCredentials(const SavedCredentials(loginId: 'ravi', password: 'secret'));
    }
  }

  test('login with Remember me keeps a 30-day session, credentials and the login id', () async {
    final user = await withServer(() => AuthService.login(loginId: 'ravi', password: 'secret', rememberMe: true));
    expect(user.id, 'u1');
    expect(user.role, 'franchisee');

    final session = (await StorageService.getSession())!;
    expect(session.rememberMe, isTrue);
    expect(session.expiresAt.difference(session.startedAt), SessionPolicy.rememberMeDuration);
    expect((await StorageService.readCredentials())?.password, 'secret');
    expect(await StorageService.getRememberedLogin(), 'ravi');

    final restored = await withServer(AuthService.restoreSession);
    expect(restored.state, SessionState.authenticated);
    expect(restored.user?.id, 'u1');
  });

  test('login without Remember me keeps no password and a short session', () async {
    await withServer(() => AuthService.login(loginId: 'ravi', password: 'secret', rememberMe: false));
    final session = (await StorageService.getSession())!;
    expect(session.rememberMe, isFalse);
    expect(session.expiresAt.difference(session.startedAt), SessionPolicy.standardDuration);
    expect(await StorageService.readCredentials(), isNull);
    expect(await StorageService.getRememberedLogin(), isNull);
  });

  test('a session left by an older build (token, no session window) goes to login', () async {
    await StorageService.saveToken(server.issueToken('u1'));
    await StorageService.saveUser(UserModel(id: 'u1', username: 'ravi', fullName: 'Ravi', email: '', role: 'franchisee'));

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.signedOut);
    expect(await StorageService.getToken(), isNull);
  });

  test('Remember me: an expired token is renewed silently with the saved login', () async {
    await storeSession(token: makeJwt('u1', DateTime.now().subtract(const Duration(hours: 1))), rememberMe: true);

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.authenticated);
    expect(result.user?.id, 'u1');
    expect(server.loginCalls, 1);
    expect(server.validTokens, contains(await StorageService.getToken()));
  });

  test('Remember me: a token the server rejects is renewed silently', () async {
    await storeSession(token: makeJwt('u1', DateTime.now().add(const Duration(hours: 5))), rememberMe: true);

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.authenticated);
    expect(server.loginCalls, 1);
  });

  test('without Remember me a rejected token ends on the login screen, never the portal', () async {
    await storeSession(token: makeJwt('u1', DateTime.now().add(const Duration(hours: 5))), rememberMe: false);

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.signedOut);
    expect(result.message, contains('expired'));
    expect(server.loginCalls, 0);
    expect(await StorageService.getToken(), isNull);
    expect(await StorageService.getUser(), isNull);
  });

  test('a closed 30-day window signs out even with saved credentials', () async {
    await storeSession(
      token: server.issueToken('u1'),
      rememberMe: true,
      expiresAt: DateTime.now().subtract(const Duration(minutes: 1)),
    );

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.signedOut);
    expect(await StorageService.readCredentials(), isNull);
    expect(server.loginCalls, 0);
  });

  test('a token issued for another account is never used', () async {
    await storeSession(token: server.issueToken('someone-else'), rememberMe: true);

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.signedOut);
    expect(await StorageService.getToken(), isNull);
  });

  test('a changed password clears the saved login', () async {
    await storeSession(token: makeJwt('u1', DateTime.now().subtract(const Duration(hours: 1))), rememberMe: true);
    server.passwords['ravi'] = 'new-password';

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.signedOut);
    expect(result.message, contains('no longer valid'));
    expect(await StorageService.readCredentials(), isNull);
  });

  test('offline at start: the session is kept for a retry, not opened and not wiped', () async {
    await storeSession(token: server.issueToken('u1'), rememberMe: true);
    server.offline = true;

    final result = await withServer(AuthService.restoreSession);
    expect(result.state, SessionState.unreachable);
    expect(await StorageService.getToken(), isNotNull);
    expect(await StorageService.readCredentials(), isNotNull);

    server.offline = false;
    final retry = await withServer(AuthService.restoreSession);
    expect(retry.state, SessionState.authenticated);
  });

  test('a 401 during use renews once for parallel requests and retries them', () async {
    await storeSession(token: makeJwt('u1', DateTime.now().add(const Duration(hours: 5))), rememberMe: true);
    var recoveries = 0;
    ApiClient.onUnauthorized = () async {
      recoveries++;
      final result = await AuthService.renewSession();
      return result.state == SessionState.authenticated;
    };

    final responses = await withServer(() => Future.wait([
          ApiClient.get('/api/v1/user/get-wallet-balance'),
          ApiClient.get('/api/v1/user/get-wallet-balance'),
        ]));
    expect(responses.every((r) => r.success), isTrue);
    expect(recoveries, 1);
    expect(server.loginCalls, 1);
    expect(server.walletCalls, 2);
  });

  test('logout forgets the password but keeps the remembered login id', () async {
    await withServer(() => AuthService.login(loginId: 'ravi', password: 'secret', rememberMe: true));
    await withServer(AuthService.logout);

    expect(await StorageService.getToken(), isNull);
    expect(await StorageService.getSession(), isNull);
    expect(await StorageService.readCredentials(), isNull);
    expect(await StorageService.getRememberedLogin(), 'ravi');
  });
}
