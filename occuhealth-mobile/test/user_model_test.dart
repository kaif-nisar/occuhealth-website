import 'package:flutter_test/flutter_test.dart';
import 'package:occuhealth_mobile/models/dashboard_models.dart';
import 'package:occuhealth_mobile/models/user_model.dart';

void main() {
  group('UserModel role resolution', () {
    // The login endpoint sends role = creator's role, myrole = the account's own role.
    test('franchisee created by an admin is NOT treated as admin', () {
      final user = UserModel.fromJson({
        'accessToken': 't',
        'userData': {'_id': 'f1', 'username': 'fr', 'role': 'admin', 'myrole': 'franchisee'},
      });
      expect(user.role, 'franchisee');
      expect(user.isAdmin, isFalse);
      expect(user.dashboardAccess, DashboardAccess.franchisee);
      expect(user.bookingActorId, 'f1');
    });

    test('staff of an admin keeps admin tools but gets no dashboard data', () {
      final user = UserModel.fromJson({
        'userData': {'_id': 's1', 'username': 'st', 'role': 'admin', 'myrole': 'staff'},
      });
      expect(user.role, 'staff');
      expect(user.parentRole, 'admin');
      expect(user.isAdmin, isTrue); // All Cases / Enter Result, gated by server permissions
      expect(user.dashboardAccess, DashboardAccess.restricted);
    });

    test('staff of a franchisee acts for the parent portal', () {
      // Shape of get-current-user: ApiResponse envelope around the raw user document.
      final user = UserModel.fromJson({
        'statusCode': 200,
        'success': true,
        'message': 'Current user retrieved successfully',
        'data': {
          '_id': 's2',
          'username': 'st2',
          'role': 'staff',
          'parentRole': 'franchisee',
          'parentUser': 'f9',
        },
      });
      expect(user.id, 's2');
      expect(user.isAdmin, isFalse);
      expect(user.dashboardAccess, DashboardAccess.restricted);
      expect(user.bookingActorId, 'f9');
    });

    test('staff with unknown parent falls back to own id (owns no bookings)', () {
      final user = UserModel.fromJson({
        'data': {'_id': 's3', 'role': 'staff'},
      });
      expect(user.isAdmin, isFalse);
      expect(user.bookingActorId, 's3');
    });

    test('admin account gets the tenant dashboard', () {
      final user = UserModel.fromJson({
        'data': {'_id': 'a1', 'role': 'admin'},
      });
      expect(user.isAdmin, isTrue);
      expect(user.dashboardAccess, DashboardAccess.admin);
    });

    test('unknown roles fail closed', () {
      final user = UserModel.fromJson({
        'data': {'_id': 'x1', 'role': 'sales'},
      });
      expect(user.isAdmin, isFalse);
      expect(user.dashboardAccess, DashboardAccess.restricted);
    });

    test('persisted round trip keeps the real role and parent', () {
      final original = UserModel.fromJson({
        'userData': {'_id': 's1', 'role': 'franchisee', 'myrole': 'staff', 'parentUser': 'p1'},
      });
      final restored = UserModel.fromJson(original.toJson());
      expect(restored.role, 'staff');
      expect(restored.parentRole, 'franchisee');
      expect(restored.parentUserId, 'p1');
      expect(original.toJson()['schemaVersion'], UserModel.storageSchemaVersion);
    });
  });

  group('DashboardRange', () {
    final now = DateTime(2026, 12, 12, 15, 30);

    test('one month ends now and starts at midnight a month ago', () {
      final r = DashboardRange.resolve(DashboardPeriod.oneMonth, now: now);
      expect(r.start, DateTime(2026, 11, 12));
      expect(r.end, now);
    });

    test('yesterday covers the whole previous day', () {
      final r = DashboardRange.resolve(DashboardPeriod.yesterday, now: now);
      expect(r.start, DateTime(2026, 12, 11));
      expect(r.end, DateTime(2026, 12, 11, 23, 59, 59, 999));
    });

    test('custom range ending today ends at now', () {
      final r = DashboardRange.resolve(
        DashboardPeriod.custom,
        customStart: DateTime(2026, 12, 1),
        customEnd: DateTime(2026, 12, 12),
        now: now,
      );
      expect(r.start, DateTime(2026, 12, 1));
      expect(r.end, now);
    });

    test('all time has no start', () {
      final r = DashboardRange.resolve(DashboardPeriod.allTime, now: now);
      expect(r.start, isNull);
      expect(r.spanInDays, isNull);
    });
  });
}
