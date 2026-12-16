/// What the home dashboard is allowed to show for the signed-in account.
enum DashboardAccess {
  /// Admin / super admin: tenant-wide figures, exactly like the website admin dashboard.
  admin,

  /// Franchisee family: only the portal's own bookings, wallet and target,
  /// exactly like the website franchisee dashboard.
  franchisee,

  /// Staff (and any unrecognised role): no business data on the dashboard.
  restricted,
}

class UserModel {
  /// Bump when the persisted shape or the meaning of a stored field changes, so
  /// records written by an older build are discarded instead of trusted.
  static const int storageSchemaVersion = 2;

  final String id;
  final String username;
  final String fullName;
  final String email;

  /// The account's own role (admin, superFranchisee, franchisee, subFranchisee, staff, ...).
  final String role;

  /// For staff: the role of the portal that created them (their parent account).
  final String? parentRole;

  /// For staff: the account they work on behalf of. Bookings made by staff are
  /// owned by this account.
  final String? parentUserId;

  final String? staffType;
  final String? phone;
  final String? labName;
  final String? logoUrl;
  final String? pdfFormat;
  final String? token;
  final Map<String, dynamic>? tenant;

  UserModel({
    required this.id,
    required this.username,
    required this.fullName,
    required this.email,
    required this.role,
    this.parentRole,
    this.parentUserId,
    this.staffType,
    this.phone,
    this.labName,
    this.logoUrl,
    this.pdfFormat,
    this.token,
    this.tenant,
  });

  String get _roleKey => role.trim().toLowerCase();
  String get _parentRoleKey => (parentRole ?? '').trim().toLowerCase();

  static bool _isAdminRoleKey(String key) => key == 'admin' || key == 'superadmin';

  bool get isStaff => _roleKey == 'staff';

  /// A real admin / super admin account (not staff working inside an admin portal).
  bool get isAdminAccount => _isAdminRoleKey(_roleKey);

  bool get isFranchisee =>
      _roleKey == 'franchisee' || _roleKey == 'superfranchisee' || _roleKey == 'subfranchisee';

  /// Mirrors the backend's `isAdminActor()`: admin accounts plus staff created by an
  /// admin. Gates the admin workspaces (All Cases, Enter Result, Report Format); the
  /// server still applies each staff member's individual permissions.
  bool get isAdmin => isAdminAccount || (isStaff && _isAdminRoleKey(_parentRoleKey));

  // Strict RBAC: only admin actors can access Enter Result & Report Format.
  bool get canEnterResult => isAdmin;
  bool get canAccessReportFormat => isAdmin;

  /// The account whose bookings this user works with. Staff act for their parent
  /// portal; if that is unknown we fall back to the staff member's own id, which
  /// owns no bookings, so data stays hidden rather than leaking.
  String get bookingActorId {
    if (isStaff) {
      final parent = (parentUserId ?? '').trim();
      return parent.isNotEmpty ? parent : id;
    }
    return id;
  }

  DashboardAccess get dashboardAccess {
    if (isAdminAccount) return DashboardAccess.admin;
    if (isFranchisee) return DashboardAccess.franchisee;
    return DashboardAccess.restricted;
  }

  // Assigned website report format page (e.g. reportFormat, reportFormat1, reportFormat3, reportFormat4)
  String get assignedReportFormat {
    final fmt = (pdfFormat ?? '').trim();
    if (fmt.isNotEmpty) return fmt;
    return 'reportFormat';
  }

  String get roleDisplay {
    switch (_roleKey) {
      case 'admin':
        return 'Admin';
      case 'superadmin':
        return 'Super Admin';
      case 'superfranchisee':
        return 'Super Franchise';
      case 'franchisee':
        return 'Franchise';
      case 'subfranchisee':
        return 'Sub Franchise';
      case 'staff':
        return 'Staff';
      default:
        return role;
    }
  }

  /// Picks the user object out of the shapes the API returns:
  /// login (`{ userData }`), legacy (`{ user }`), get-current-user's ApiResponse
  /// envelope (`{ statusCode, data, message }`), or an already-flat user map.
  static Map<String, dynamic> _extractUserPayload(Map<String, dynamic> json) {
    for (final key in const ['userData', 'user']) {
      final value = json[key];
      if (value is Map<String, dynamic>) return value;
    }
    final data = json['data'];
    if (data is Map<String, dynamic> &&
        (data.containsKey('_id') || data.containsKey('role') || data.containsKey('username'))) {
      return data;
    }
    return json;
  }

  static String? _idOf(dynamic value) {
    if (value == null) return null;
    if (value is Map) {
      final nested = value['_id'] ?? value['id'];
      return nested?.toString();
    }
    final text = value.toString().trim();
    return text.isEmpty ? null : text;
  }

  static String? _cleanString(dynamic value) {
    if (value == null) return null;
    final text = value.toString().trim();
    return text.isEmpty ? null : text;
  }

  factory UserModel.fromJson(Map<String, dynamic> json, {String? token}) {
    final userData = _extractUserPayload(json);

    // The login endpoint sends `role` = the creator's role and `myrole` = the account's
    // own role (the website redirects on `myrole`). Every other source sends the real
    // role in `role`. Trusting `role` from login made staff and admin-created
    // franchisees look like admins, so `myrole` always wins when present.
    final myRole = _cleanString(userData['myrole']);
    final rawRole = _cleanString(userData['role']);
    final roleStr = myRole ?? rawRole ?? '';

    final createdByMap = userData['createdBy'] is Map ? userData['createdBy'] as Map : null;
    final tenantMap = userData['tenantId'] is Map<String, dynamic>
        ? userData['tenantId'] as Map<String, dynamic>
        : (userData['tenant'] is Map<String, dynamic> ? userData['tenant'] as Map<String, dynamic> : null);

    final isStaffRole = roleStr.toLowerCase() == 'staff';
    String? parentRole = _cleanString(userData['parentRole']);
    if (parentRole == null && isStaffRole) {
      // Login payload: for staff, `role` carries the parent portal's role.
      parentRole = (myRole != null ? rawRole : null) ?? _cleanString(createdByMap?['role']);
    }

    String? resolvedPdfFormat;
    if (isStaffRole) {
      resolvedPdfFormat = createdByMap?['pdfFormat']?.toString() ?? userData['pdfFormat']?.toString();
    } else {
      resolvedPdfFormat = userData['pdfFormat']?.toString() ?? createdByMap?['pdfFormat']?.toString();
    }
    if ((resolvedPdfFormat == null || resolvedPdfFormat.trim().isEmpty) && tenantMap != null) {
      final adminDetails = tenantMap['adminDetails'];
      if (adminDetails is Map && adminDetails['userId'] is Map) {
        resolvedPdfFormat = adminDetails['userId']['pdfFormat']?.toString();
      }
    }

    return UserModel(
      id: userData['_id']?.toString() ?? userData['id']?.toString() ?? '',
      username: userData['username']?.toString() ?? '',
      fullName: userData['fullName']?.toString() ?? userData['name']?.toString() ?? userData['username']?.toString() ?? '',
      email: userData['email']?.toString() ?? '',
      role: roleStr,
      parentRole: parentRole,
      parentUserId: _idOf(userData['parentUser']) ?? _cleanString(userData['parentUserId']),
      staffType: _cleanString(userData['staffType']),
      phone: userData['phoneNumber']?.toString() ?? userData['phone']?.toString(),
      labName: userData['LabName']?.toString() ?? userData['labName']?.toString(),
      logoUrl: userData['logo']?.toString() ?? userData['logoUrl']?.toString(),
      pdfFormat: resolvedPdfFormat,
      token: token ?? json['accessToken']?.toString() ?? json['token']?.toString(),
      tenant: tenantMap,
    );
  }

  /// Fills the fields this profile lacks from [other] when both describe the same
  /// account (get-current-user omits some values the login response carries).
  UserModel withFallback(UserModel? other) {
    if (other == null || other.id != id) return this;
    String? pick(String? a, String? b) => (a != null && a.trim().isNotEmpty) ? a : b;
    return UserModel(
      id: id,
      username: username.isNotEmpty ? username : other.username,
      fullName: fullName.isNotEmpty ? fullName : other.fullName,
      email: email.isNotEmpty ? email : other.email,
      role: role.isNotEmpty ? role : other.role,
      parentRole: pick(parentRole, other.parentRole),
      parentUserId: pick(parentUserId, other.parentUserId),
      staffType: pick(staffType, other.staffType),
      phone: pick(phone, other.phone),
      labName: pick(labName, other.labName),
      logoUrl: pick(logoUrl, other.logoUrl),
      pdfFormat: pick(pdfFormat, other.pdfFormat),
      token: pick(token, other.token),
      tenant: tenant ?? other.tenant,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'schemaVersion': storageSchemaVersion,
      'id': id,
      'username': username,
      'fullName': fullName,
      'email': email,
      'role': role,
      'parentRole': parentRole,
      'parentUserId': parentUserId,
      'staffType': staffType,
      'phone': phone,
      'labName': labName,
      'logoUrl': logoUrl,
      'pdfFormat': pdfFormat,
      'token': token,
      'tenant': tenant,
    };
  }
}
