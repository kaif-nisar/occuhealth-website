import '../models/dashboard_models.dart';
import '../models/wallet_model.dart';
import 'api_client.dart';

class DashboardService {
  /// Admin overview — the same endpoint and parameters as the website admin
  /// dashboard (`dashboard.js`). The server decides what the caller may see.
  static Future<AdminDashboardData> fetchAdminOverview({
    required DashboardRange range,
    required DashboardScope scope,
    int franchisePage = 1,
  }) async {
    final params = <String, String>{'scope': scope.apiValue};
    if (range.start != null) {
      params['startDate'] = range.start!.toUtc().toIso8601String();
    }
    params['endDate'] = range.end.toUtc().toIso8601String();
    if (franchisePage > 1) {
      params['franchisePage'] = franchisePage.toString();
    }

    final query = Uri(queryParameters: params).query;
    final response = await ApiClient.get('/api/v1/user/get-booking-for-dashboard?$query');
    if (!response.success || response.data is! Map<String, dynamic>) {
      throw Exception(response.message ?? 'Unable to load dashboard figures.');
    }
    return AdminDashboardData.fromJson(response.data as Map<String, dynamic>);
  }

  /// Tenant subscription health (website admin dashboard header tiles).
  static Future<SubscriptionInfo> fetchSubscription() async {
    final response = await ApiClient.post('/api/v1/user/check-subscription');
    if (response.data is! Map<String, dynamic>) {
      throw Exception(response.message ?? 'Unable to load subscription status.');
    }
    final data = response.data as Map<String, dynamic>;
    if (!response.success && data['subscription'] == null) {
      throw Exception(response.message ?? 'Unable to load subscription status.');
    }
    return SubscriptionInfo.fromJson(data);
  }

  /// Wallet of the signed-in portal. No userId is sent: the server resolves the
  /// caller's own account, so the client cannot ask for anyone else's balance.
  static Future<WalletModel> fetchWallet() async {
    final response = await ApiClient.get('/api/v1/user/get-wallet-balance');
    if (!response.success || response.data is! Map<String, dynamic>) {
      throw Exception(response.message ?? 'Unable to load wallet balance.');
    }
    return WalletModel.fromJson(response.data as Map<String, dynamic>);
  }

  /// Current month sales target of the signed-in franchise portal
  /// (website franchisee dashboard target card).
  static Future<MonthlyTarget> fetchCurrentTarget() async {
    final response = await ApiClient.get('/api/v1/target/targets/current');
    if (!response.success || response.data is! Map<String, dynamic>) {
      throw Exception(response.message ?? 'Unable to load your monthly target.');
    }
    return MonthlyTarget.fromJson(response.data as Map<String, dynamic>);
  }
}
