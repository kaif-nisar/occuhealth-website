import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';
import 'storage_service.dart';

class ApiResponse {
  final bool success;
  final int statusCode;
  final dynamic data;
  final String? message;

  /// True when the server was never reached (offline, DNS failure, timeout).
  /// Such a failure says nothing about whether the session is still valid.
  final bool isNetworkError;

  ApiResponse({
    required this.success,
    required this.statusCode,
    this.data,
    this.message,
    this.isNetworkError = false,
  });

  bool get isUnauthorized => statusCode == 401;

  /// The server answered and refused the request itself (bad token, wrong
  /// password, locked account, unknown user ...).
  bool get isClientError => !isNetworkError && statusCode >= 400 && statusCode < 500;
}

class ApiClient {
  static const Duration timeoutDuration = Duration(seconds: 35);

  /// Called when a signed-in request is rejected with 401 (the access token has
  /// expired or was revoked). Returns true when a fresh token was obtained; the
  /// request is then retried once. Wired to the AuthProvider in main.dart.
  static Future<bool> Function()? onUnauthorized;

  /// Requests that fail together share one recovery attempt.
  static Future<bool>? _recovery;

  static Future<bool> _recoverSession() {
    final handler = onUnauthorized;
    if (handler == null) return Future.value(false);
    return _recovery ??= handler()
        .catchError((Object _) => false)
        .whenComplete(() => _recovery = null);
  }

  static Map<String, String> _headers(String? token, {bool isMultipart = false}) {
    final headers = <String, String>{
      'Accept': 'application/json',
    };

    if (!isMultipart) {
      headers['Content-Type'] = 'application/json';
    }

    if (token != null && token.isNotEmpty) {
      headers['Authorization'] = 'Bearer $token';
    }

    return headers;
  }

  /// Formats low-level HTTP / browser fetch exceptions into actionable English messages.
  static String _formatErrorMessage(Object e) {
    final errStr = e.toString();
    if (errStr.contains('Failed to fetch') || errStr.contains('XMLHttpRequest')) {
      return 'Browser CORS Restriction: The browser blocked the cross-origin request to the server.\n'
          'Please launch the app using "node mobile_preview.js" or run as a native mobile/desktop build.';
    }
    return 'Unexpected error: $errStr';
  }

  /// Sends a request built by [build] (called again for the retry, so multipart
  /// bodies are rebuilt). A 401 on a signed-in request triggers one session
  /// recovery and, if that produced a new token, one retry.
  static Future<ApiResponse> _send(
    Future<http.Response> Function(Map<String, String> headers) build, {
    bool isMultipart = false,
    bool handleUnauthorized = true,
    String timeoutMessage = 'Request timed out. Please check your internet connection.',
    String networkMessage = 'Unable to reach the server. Please check your network connection.',
  }) async {
    try {
      final token = await StorageService.getToken();
      var response = await build(_headers(token, isMultipart: isMultipart)).timeout(timeoutDuration);

      if (response.statusCode == 401 && handleUnauthorized && token != null && token.isNotEmpty) {
        // A parallel request may already have renewed the token.
        final current = await StorageService.getToken();
        final alreadyRenewed = current != null && current.isNotEmpty && current != token;
        if (alreadyRenewed || await _recoverSession()) {
          final fresh = await StorageService.getToken();
          response = await build(_headers(fresh, isMultipart: isMultipart)).timeout(timeoutDuration);
        }
      }

      return _handleResponse(response);
    } on TimeoutException {
      return ApiResponse(success: false, statusCode: 408, message: timeoutMessage, isNetworkError: true);
    } on SocketException {
      return ApiResponse(success: false, statusCode: 503, message: networkMessage, isNetworkError: true);
    } on http.ClientException catch (e) {
      final message = e.toString().contains('XMLHttpRequest') || e.toString().contains('Failed to fetch')
          ? _formatErrorMessage(e)
          : networkMessage;
      return ApiResponse(success: false, statusCode: 503, message: message, isNetworkError: true);
    } on IOException {
      return ApiResponse(success: false, statusCode: 503, message: networkMessage, isNetworkError: true);
    } catch (e) {
      return ApiResponse(success: false, statusCode: 500, message: _formatErrorMessage(e));
    }
  }

  static Future<ApiResponse> get(String endpoint, {bool handleUnauthorized = true}) async {
    final baseUrl = await StorageService.getServerUrl();
    final uri = Uri.parse('$baseUrl$endpoint');
    return _send(
      (headers) => http.get(uri, headers: headers),
      handleUnauthorized: handleUnauthorized,
    );
  }

  static Future<ApiResponse> post(
    String endpoint, {
    Map<String, dynamic>? body,
    bool handleUnauthorized = true,
  }) async {
    final baseUrl = await StorageService.getServerUrl();
    final uri = Uri.parse('$baseUrl$endpoint');
    final encoded = body != null ? jsonEncode(body) : null;
    return _send(
      (headers) => http.post(uri, headers: headers, body: encoded),
      handleUnauthorized: handleUnauthorized,
    );
  }

  static Future<ApiResponse> postMultipart(
    String endpoint, {
    required Map<String, String> fields,
    File? file,
    String fileField = 'file',
  }) async {
    final baseUrl = await StorageService.getServerUrl();
    final uri = Uri.parse('$baseUrl$endpoint');
    final File? attachment = (file != null && await file.exists()) ? file : null;

    return _send(
      (headers) async {
        final request = http.MultipartRequest('POST', uri);
        request.headers.addAll(headers);
        request.fields.addAll(fields);

        if (attachment != null) {
          final filename = attachment.path.split(Platform.pathSeparator).last;
          final extension = filename.split('.').last.toLowerCase();

          MediaType contentType = MediaType('application', 'octet-stream');
          if (extension == 'jpg' || extension == 'jpeg') {
            contentType = MediaType('image', 'jpeg');
          } else if (extension == 'png') {
            contentType = MediaType('image', 'png');
          } else if (extension == 'pdf') {
            contentType = MediaType('application', 'pdf');
          }

          request.files.add(await http.MultipartFile.fromPath(
            fileField,
            attachment.path,
            filename: filename,
            contentType: contentType,
          ));
        }

        final streamedResponse = await request.send();
        return http.Response.fromStream(streamedResponse);
      },
      isMultipart: true,
      timeoutMessage: 'Upload timed out. Please try again.',
      networkMessage: 'Network error. Please check your internet connection.',
    );
  }

  static ApiResponse _handleResponse(http.Response response) {
    dynamic parsedBody;
    try {
      parsedBody = jsonDecode(response.body);
    } catch (_) {
      parsedBody = response.body;
    }

    final isSuccess = response.statusCode >= 200 && response.statusCode < 300;

    String? errorMsg;
    if (!isSuccess) {
      if (parsedBody is Map) {
        errorMsg = parsedBody['message']?.toString() ??
            parsedBody['error']?.toString() ??
            'Request failed with status code ${response.statusCode}';
      } else {
        errorMsg = 'Request failed with status code ${response.statusCode}';
      }
    }

    return ApiResponse(
      success: isSuccess,
      statusCode: response.statusCode,
      data: parsedBody,
      message: errorMsg,
    );
  }
}
