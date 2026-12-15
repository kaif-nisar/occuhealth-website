import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../../models/booking_model.dart';
import '../../models/dashboard_models.dart';
import '../../models/user_model.dart';
import '../../providers/auth_provider.dart';
import '../../providers/dashboard_provider.dart';
import '../../theme/app_colors.dart';
import '../../utils/formatters.dart';
import '../../widgets/dashboard_widgets.dart';
import '../../widgets/report_download_sheet.dart';
import '../../widgets/status_badge.dart';
import '../auth/login_screen.dart';
import '../booking/list_bookings_screen.dart';
import '../booking/new_booking_screen.dart';
import '../cases/all_cases_screen.dart';
import '../reports/enter_result_screen.dart';
import '../reports/report_format_screen.dart';

/// Role-aware home screen.
///
/// * Admin: tenant-wide overview, same data and filters as the website admin dashboard.
/// * Franchise portals: wallet, monthly target and only their own bookings, as on
///   the website franchisee dashboard.
/// * Staff: no business data (client security requirement) — quick actions only.
class DashboardScreen extends StatefulWidget {
  const DashboardScreen({super.key});

  @override
  State<DashboardScreen> createState() => _DashboardScreenState();
}

class _DashboardScreenState extends State<DashboardScreen> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      context.read<DashboardProvider>().load();
    });
  }

  void _handleLogout() {
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: const Text('Confirm Logout'),
        content: const Text('Are you sure you want to sign out from OccuHealth?'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Cancel'),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(backgroundColor: AppColors.danger),
            onPressed: () async {
              Navigator.of(ctx).pop();
              await Provider.of<AuthProvider>(context, listen: false).logout();
              if (mounted) {
                Navigator.of(context).pushReplacement(
                  MaterialPageRoute(builder: (_) => const LoginScreen()),
                );
              }
            },
            child: const Text('Sign Out'),
          ),
        ],
      ),
    );
  }

  Future<void> _openNewBooking() async {
    await Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => const NewBookingScreen()),
    );
    // A booking may have been created: refresh what this account is allowed to see.
    if (mounted) context.read<DashboardProvider>().load();
  }

  void _openListBookings() {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => const ListBookingsScreen()),
    );
  }

  Future<void> _pickCustomRange(DashboardProvider dash) async {
    final now = DateTime.now();
    final current = dash.customRange ??
        DateTimeRange(
          start: dash.activeRange.start ?? DateTime(now.year, now.month - 1, now.day),
          end: now,
        );
    final picked = await showDateRangePicker(
      context: context,
      firstDate: DateTime(2015),
      lastDate: now,
      initialDateRange: DateTimeRange(
        start: current.start.isAfter(now) ? now : current.start,
        end: current.end.isAfter(now) ? now : current.end,
      ),
      helpText: 'Select dashboard period',
      saveText: 'Apply',
    );
    if (picked != null && mounted) dash.setCustomRange(picked);
  }

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthProvider>();
    final dash = context.watch<DashboardProvider>();
    final user = auth.user;
    final access = user?.dashboardAccess ?? DashboardAccess.restricted;
    final canUseAdminTools = auth.isAdmin;

    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(
        // Top navigation bar displaying the official OccuHealth brand logo and active lab/role label
        title: Row(
          children: [
            Image.asset(
              'assets/logo.png',
              height: 32,
              fit: BoxFit.contain,
              errorBuilder: (_, __, ___) => Container(
                padding: const EdgeInsets.all(7),
                decoration: BoxDecoration(
                  color: AppColors.primary,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: const Icon(Icons.local_hospital_rounded, color: Colors.white, size: 18),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'OccuHealth',
                    style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w800,
                      color: AppColors.textPrimary,
                      letterSpacing: -0.3,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  Text(
                    user?.labName ?? user?.roleDisplay ?? 'Diagnostic Lab',
                    style: const TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w500,
                      color: AppColors.textMuted,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
          ],
        ),
        actions: [
          if (access != DashboardAccess.restricted)
            IconButton(
              icon: const Icon(Icons.refresh_rounded, color: AppColors.textSecondary),
              tooltip: 'Refresh dashboard',
              onPressed: dash.isBusy ? null : dash.load,
            ),
          IconButton(
            icon: const Icon(Icons.logout_rounded, color: AppColors.textMuted),
            tooltip: 'Logout',
            onPressed: _handleLogout,
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: dash.load,
        child: SingleChildScrollView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _buildWelcomeBanner(user, access),
              const SizedBox(height: 22),
              if (access == DashboardAccess.admin) ..._buildAdminOverview(dash),
              if (access == DashboardAccess.franchisee) ..._buildFranchiseeOverview(dash),
              if (access == DashboardAccess.restricted) ...[
                _buildRestrictedNotice(),
                const SizedBox(height: 24),
              ],
              ..._buildWorkspaces(access, canUseAdminTools, dash),
              if (access != DashboardAccess.restricted) ..._buildRecentBookings(dash, isAdmin: canUseAdminTools),
              const SizedBox(height: 12),
            ],
          ),
        ),
      ),
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Welcome banner (all roles)
  // ═══════════════════════════════════════════════════════════════════════

  Widget _buildWelcomeBanner(UserModel? user, DashboardAccess access) {
    final IconData roleIcon;
    final String tagline;
    switch (access) {
      case DashboardAccess.admin:
        roleIcon = Icons.verified_user_rounded;
        tagline = 'Lab operations, revenue and subscription health in one view.';
        break;
      case DashboardAccess.franchisee:
        roleIcon = Icons.store_rounded;
        tagline = 'Register patients, track barcodes, and download completed reports.';
        break;
      case DashboardAccess.restricted:
        roleIcon = Icons.badge_rounded;
        tagline = 'Register patients and manage sample collection.';
        break;
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: [Color(0xFF0F6CBD), Color(0xFF1D86DE)],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        borderRadius: BorderRadius.circular(22),
        boxShadow: [
          BoxShadow(
            color: AppColors.primary.withValues(alpha: 0.25),
            blurRadius: 18,
            offset: const Offset(0, 8),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.2),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(roleIcon, color: Colors.white, size: 14),
                    const SizedBox(width: 6),
                    Text(
                      user?.roleDisplay ?? 'User',
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
              Text(
                Formatters.date(DateTime.now()),
                style: TextStyle(
                  color: Colors.white.withValues(alpha: 0.85),
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          // Personalized greeting header for the signed-in user
          Text(
            'Welcome, ${_displayName(user)}!',
            style: const TextStyle(
              fontSize: 22,
              fontWeight: FontWeight.w800,
              color: Colors.white,
              letterSpacing: -0.3,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            tagline,
            style: TextStyle(
              fontSize: 12,
              color: Colors.white.withValues(alpha: 0.9),
              fontWeight: FontWeight.w400,
            ),
          ),
          const SizedBox(height: 18),

          // Primary quick-action button to register a new patient booking
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              style: ElevatedButton.styleFrom(
                backgroundColor: Colors.white,
                foregroundColor: AppColors.primary,
                elevation: 0,
                padding: const EdgeInsets.symmetric(vertical: 13),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
              ),
              onPressed: _openNewBooking,
              icon: const Icon(Icons.add_circle_rounded, size: 20),
              label: const Text(
                'New Patient Booking',
                style: TextStyle(fontWeight: FontWeight.w800, fontSize: 14),
              ),
            ),
          ),
        ],
      ),
    );
  }

  String _displayName(UserModel? user) {
    final name = (user?.fullName ?? '').trim();
    if (name.isNotEmpty) return name;
    final username = (user?.username ?? '').trim();
    return username.isNotEmpty ? username : 'there';
  }

  Widget _syncLabel(DashboardProvider dash) {
    if (dash.isBusy) {
      return const SizedBox(
        width: 14,
        height: 14,
        child: CircularProgressIndicator(strokeWidth: 2),
      );
    }
    final synced = dash.lastSyncedAt;
    if (synced == null) return const SizedBox.shrink();
    return Text(
      'Updated ${Formatters.time(synced)}',
      style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppColors.textLight),
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Admin overview (mirrors website dashboard.js)
  // ═══════════════════════════════════════════════════════════════════════

  List<Widget> _buildAdminOverview(DashboardProvider dash) {
    final data = dash.overview;
    return [
      DashboardSectionLabel('LAB OVERVIEW', trailing: _syncLabel(dash)),
      const SizedBox(height: 10),
      _buildPeriodFilter(dash),
      const SizedBox(height: 10),
      _buildScopeRow(dash),
      const SizedBox(height: 12),
      if (dash.overviewError != null) ...[
        DashboardInlineError(
          message: data == null
              ? 'Could not load dashboard figures. ${dash.overviewError}'
              : 'Showing the last loaded figures. ${dash.overviewError}',
          onRetry: dash.load,
        ),
        const SizedBox(height: 12),
      ],
      if (data == null && dash.isOverviewLoading)
        const DashboardCard(
          child: SizedBox(
            height: 120,
            child: Center(child: CircularProgressIndicator()),
          ),
        )
      else if (data != null) ...[
        _buildAdminKpis(data, dash.activeRange),
        const SizedBox(height: 14),
        _buildSubscriptionCard(dash),
        const SizedBox(height: 14),
        _buildRevenueCard(data, dash.activeRange),
        if (data.topTests.isNotEmpty) ...[
          const SizedBox(height: 14),
          _buildTopTestsCard(data),
        ],
        if (data.franchiseTotal > 0 || data.franchisees.isNotEmpty) ...[
          const SizedBox(height: 14),
          _buildFranchiseNetworkCard(dash, data),
        ],
      ] else
        _buildSubscriptionCard(dash),
      const SizedBox(height: 24),
    ];
  }

  Widget _buildPeriodFilter(DashboardProvider dash) {
    final presets = DashboardPeriod.values.where((p) => p != DashboardPeriod.custom).toList();
    final isCustom = dash.period == DashboardPeriod.custom;
    final customLabel = isCustom && dash.customRange != null
        ? '${Formatters.shortDate(dash.customRange!.start)} – ${Formatters.shortDate(dash.customRange!.end)}'
        : 'Custom';

    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          for (final p in presets)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: _filterChip(
                label: p.label,
                selected: dash.period == p,
                onTap: () => dash.setPeriod(p),
              ),
            ),
          _filterChip(
            label: customLabel,
            icon: Icons.date_range_rounded,
            selected: isCustom,
            onTap: () => _pickCustomRange(dash),
          ),
        ],
      ),
    );
  }

  Widget _filterChip({
    required String label,
    required bool selected,
    required VoidCallback onTap,
    IconData? icon,
  }) {
    return ChoiceChip(
      selected: selected,
      onSelected: (_) => onTap(),
      showCheckmark: false,
      avatar: icon == null
          ? null
          : Icon(icon, size: 15, color: selected ? Colors.white : AppColors.textSecondary),
      label: Text(label),
      selectedColor: AppColors.primary,
      backgroundColor: Colors.white,
      side: BorderSide(color: selected ? AppColors.primary : AppColors.border),
      labelStyle: TextStyle(
        color: selected ? Colors.white : AppColors.textSecondary,
        fontWeight: FontWeight.w700,
        fontSize: 12,
      ),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
      visualDensity: VisualDensity.compact,
    );
  }

  Widget _buildScopeRow(DashboardProvider dash) {
    final range = dash.activeRange;
    final rangeText = range.start == null
        ? 'All time until ${Formatters.date(range.end)}'
        : '${Formatters.date(range.start!)} – ${Formatters.date(range.end)}';

    return Row(
      children: [
        Expanded(
          child: Text(
            rangeText,
            maxLines: 2,
            style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: AppColors.textMuted),
          ),
        ),
        const SizedBox(width: 8),
        SegmentedButton<DashboardScope>(
          segments: const [
            ButtonSegment(
              value: DashboardScope.all,
              label: Text('All Data'),
              icon: Icon(Icons.apartment_rounded, size: 15),
            ),
            ButtonSegment(
              value: DashboardScope.self,
              label: Text('Self'),
              icon: Icon(Icons.person_rounded, size: 15),
            ),
          ],
          selected: {dash.scope},
          showSelectedIcon: false,
          onSelectionChanged: (selection) => dash.setScope(selection.first),
          style: ButtonStyle(
            visualDensity: VisualDensity.compact,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            textStyle: WidgetStateProperty.all(
              const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700),
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildAdminKpis(AdminDashboardData data, DashboardRange range) {
    final tiles = [
      DashboardStatTile(
        label: 'Total bookings',
        value: Formatters.countCompact(data.totalBookings),
        semanticValue: Formatters.count(data.totalBookings),
        caption: '${Formatters.count(data.pendingTests)} pending',
        icon: Icons.folder_shared_rounded,
        accent: AppColors.primary,
      ),
      DashboardStatTile(
        label: 'Revenue',
        value: Formatters.inrCompact(data.totalRevenue),
        semanticValue: Formatters.inr(data.totalRevenue),
        caption: Formatters.inr(data.totalRevenue),
        deltaPercent: data.revenueDeltaPercent,
        deltaContext: 'vs last month',
        icon: Icons.currency_rupee_rounded,
        accent: AppColors.success,
      ),
      DashboardStatTile(
        label: 'Pending tests',
        value: Formatters.countCompact(data.pendingTests),
        semanticValue: Formatters.count(data.pendingTests),
        caption: 'Awaiting results',
        icon: Icons.hourglass_top_rounded,
        accent: AppColors.warning,
      ),
      DashboardStatTile(
        label: 'Active franchises',
        value: Formatters.countCompact(data.activeFranchises),
        semanticValue: Formatters.count(data.activeFranchises),
        caption: data.scope == 'self' ? 'Created by you' : 'In your network',
        icon: Icons.storefront_rounded,
        accent: AppColors.purple,
      ),
    ];

    return Column(
      children: [
        Row(
          children: [
            Expanded(child: tiles[0]),
            const SizedBox(width: 10),
            Expanded(child: tiles[1]),
          ],
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(child: tiles[2]),
            const SizedBox(width: 10),
            Expanded(child: tiles[3]),
          ],
        ),
      ],
    );
  }

  Widget _buildSubscriptionCard(DashboardProvider dash) {
    final sub = dash.subscription;

    if (sub == null) {
      if (dash.subscriptionError != null) {
        return DashboardInlineError(
          message: 'Subscription status unavailable. ${dash.subscriptionError}',
          onRetry: dash.load,
        );
      }
      return const SizedBox.shrink();
    }

    final remaining = sub.remainingDays;
    final StatusPill pill;
    switch (sub.status) {
      case 'active':
        pill = const StatusPill(
          label: 'Active',
          icon: Icons.check_circle_rounded,
          foreground: AppColors.successDark,
          background: AppColors.successLight,
        );
        break;
      case 'expired':
        pill = const StatusPill(
          label: 'Expired',
          icon: Icons.cancel_rounded,
          foreground: AppColors.dangerDark,
          background: AppColors.dangerLight,
        );
        break;
      default:
        pill = StatusPill(
          label: sub.status.isEmpty ? 'Unknown' : '${sub.status[0].toUpperCase()}${sub.status.substring(1)}',
          icon: Icons.info_rounded,
          foreground: AppColors.warningDark,
          background: AppColors.warningLight,
        );
    }

    final expiringSoon = remaining != null && remaining <= 15 && sub.status == 'active';

    return DashboardCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          DashboardCardHeader(
            title: 'Subscription',
            subtitle: sub.tenantName,
            icon: Icons.workspace_premium_rounded,
            trailing: pill,
          ),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(child: _subFact('Plan', sub.planLabel.toUpperCase())),
              Expanded(
                child: _subFact(
                  'Remaining',
                  remaining == null ? '--' : '$remaining ${remaining == 1 ? 'day' : 'days'}',
                ),
              ),
              Expanded(
                child: _subFact('Valid till', sub.validUntil == null ? '--' : Formatters.date(sub.validUntil!)),
              ),
            ],
          ),
          if (expiringSoon) ...[
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: AppColors.warningLight,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Row(
                children: [
                  const Icon(Icons.warning_amber_rounded, size: 16, color: AppColors.warningDark),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Subscription ends in $remaining ${remaining == 1 ? 'day' : 'days'}. Renew to avoid interruption.',
                      style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: AppColors.warningDark),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _subFact(String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppColors.textMuted)),
        const SizedBox(height: 3),
        Text(
          value,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
        ),
      ],
    );
  }

  Widget _buildRevenueCard(AdminDashboardData data, DashboardRange range) {
    final trend = RevenueTrend.fromOverview(data, range);
    if (trend == null) return const SizedBox.shrink();

    return DashboardCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          DashboardCardHeader(
            title: trend.title,
            subtitle: 'Last ${trend.bars.length} ${trend.unit} · ${Formatters.inr(trend.total)} total',
            icon: Icons.bar_chart_rounded,
          ),
          const SizedBox(height: 14),
          RevenueBarChart(bars: trend.bars),
        ],
      ),
    );
  }

  Widget _buildTopTestsCard(AdminDashboardData data) {
    return DashboardCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const DashboardCardHeader(
            title: 'Most booked tests',
            subtitle: 'Bookings in the selected period',
            icon: Icons.science_rounded,
          ),
          const SizedBox(height: 14),
          RankedBarList(
            items: data.topTests,
            formatValue: (v) => '${Formatters.count(v.round())} ${v.round() == 1 ? 'booking' : 'bookings'}',
          ),
        ],
      ),
    );
  }

  Widget _buildFranchiseNetworkCard(DashboardProvider dash, AdminDashboardData data) {
    return DashboardCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          DashboardCardHeader(
            title: 'Franchise network',
            subtitle: '${Formatters.count(data.franchiseTotal)} active '
                '${data.franchiseTotal == 1 ? 'franchise' : 'franchises'}',
            icon: Icons.hub_rounded,
            trailing: dash.isFranchisePageLoading
                ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                : null,
          ),
          const SizedBox(height: 8),
          if (data.franchisees.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 12),
              child: Text(
                'No franchise data available.',
                style: TextStyle(fontSize: 12, color: AppColors.textMuted),
              ),
            )
          else
            for (var i = 0; i < data.franchisees.length; i++) ...[
              if (i > 0) const Divider(height: 1, color: AppColors.border),
              _franchiseRow(data.franchisees[i]),
            ],
          if (data.franchiseTotalPages > 1) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                Text(
                  'Page ${data.franchisePage} of ${data.franchiseTotalPages}',
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.textMuted),
                ),
                const Spacer(),
                IconButton(
                  tooltip: 'Previous page',
                  onPressed: data.franchisePage > 1 && !dash.isFranchisePageLoading
                      ? () => dash.changeFranchisePage(-1)
                      : null,
                  icon: const Icon(Icons.chevron_left_rounded),
                ),
                IconButton(
                  tooltip: 'Next page',
                  onPressed: data.franchisePage < data.franchiseTotalPages && !dash.isFranchisePageLoading
                      ? () => dash.changeFranchisePage(1)
                      : null,
                  icon: const Icon(Icons.chevron_right_rounded),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _franchiseRow(FranchiseeSummary f) {
    final contact = [f.phone, f.email].whereType<String>().join(' · ');
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(
        children: [
          CircleAvatar(
            radius: 17,
            backgroundColor: AppColors.primaryLight,
            child: Text(
              f.fullName.isNotEmpty ? f.fullName[0].toUpperCase() : '?',
              style: const TextStyle(fontWeight: FontWeight.w800, color: AppColors.primaryDark, fontSize: 13),
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  f.fullName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: AppColors.textPrimary),
                ),
                if (contact.isNotEmpty)
                  Text(
                    contact,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11, color: AppColors.textMuted),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          f.isActive
              ? const StatusPill(
                  label: 'Active',
                  icon: Icons.check_circle_rounded,
                  foreground: AppColors.successDark,
                  background: AppColors.successLight,
                )
              : const StatusPill(
                  label: 'Inactive',
                  icon: Icons.pause_circle_rounded,
                  foreground: AppColors.textSecondary,
                  background: AppColors.surfaceSecondary,
                ),
        ],
      ),
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Franchise overview (mirrors website franchisee dashboard)
  // ═══════════════════════════════════════════════════════════════════════

  List<Widget> _buildFranchiseeOverview(DashboardProvider dash) {
    final summary = dash.bookingSummary;
    return [
      DashboardSectionLabel('MY CENTRE', trailing: _syncLabel(dash)),
      const SizedBox(height: 10),
      _buildWalletCard(dash),
      const SizedBox(height: 12),
      _buildTargetCard(dash),
      const SizedBox(height: 22),
      const DashboardSectionLabel('MY BOOKINGS'),
      const SizedBox(height: 10),
      if (!dash.hasRecentData && dash.recentError != null)
        DashboardInlineError(message: 'Could not load your bookings. ${dash.recentError}', onRetry: dash.load)
      else
        Column(
          children: [
            Row(
              children: [
                Expanded(
                  child: DashboardStatTile(
                    label: 'Total',
                    value: dash.hasRecentData ? Formatters.countCompact(summary.total) : '--',
                    caption: 'All active bookings',
                    icon: Icons.folder_shared_rounded,
                    accent: AppColors.primary,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: DashboardStatTile(
                    label: 'Pending',
                    value: dash.hasRecentData ? Formatters.countCompact(summary.pending) : '--',
                    caption: 'Awaiting results',
                    icon: Icons.hourglass_top_rounded,
                    accent: AppColors.warning,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: DashboardStatTile(
                    label: 'Completed',
                    value: dash.hasRecentData ? Formatters.countCompact(summary.completed) : '--',
                    caption: 'Reports ready',
                    icon: Icons.check_circle_rounded,
                    accent: AppColors.success,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: DashboardStatTile(
                    label: 'Needs attention',
                    value: dash.hasRecentData ? Formatters.countCompact(summary.attention) : '--',
                    caption: 'Hold, partial or clinical',
                    icon: Icons.warning_amber_rounded,
                    accent: AppColors.info,
                  ),
                ),
              ],
            ),
          ],
        ),
      const SizedBox(height: 24),
    ];
  }

  Widget _buildWalletCard(DashboardProvider dash) {
    final wallet = dash.wallet;
    if (wallet == null) {
      if (dash.walletError != null) {
        return DashboardInlineError(message: 'Wallet balance unavailable. ${dash.walletError}', onRetry: dash.load);
      }
      return const DashboardCard(
        child: SizedBox(height: 64, child: Center(child: CircularProgressIndicator())),
      );
    }

    final inOverdraft = wallet.balance < 0;
    return DashboardCard(
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: AppColors.primaryLight,
              borderRadius: BorderRadius.circular(14),
            ),
            child: const Icon(Icons.account_balance_wallet_rounded, color: AppColors.primary, size: 24),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Wallet balance',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.textMuted),
                ),
                const SizedBox(height: 2),
                Text(
                  Formatters.inr(wallet.balance),
                  style: const TextStyle(
                    fontSize: 22,
                    fontWeight: FontWeight.w800,
                    color: AppColors.textPrimary,
                    letterSpacing: -0.4,
                  ),
                ),
                if (wallet.overdraftAllowed)
                  Text(
                    'Available incl. overdraft: ${Formatters.inr(wallet.availableBalance)}',
                    style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: AppColors.textMuted),
                  ),
              ],
            ),
          ),
          if (inOverdraft)
            const StatusPill(
              label: 'Overdraft',
              icon: Icons.warning_amber_rounded,
              foreground: AppColors.dangerDark,
              background: AppColors.dangerLight,
            ),
        ],
      ),
    );
  }

  Widget _buildTargetCard(DashboardProvider dash) {
    final target = dash.target;
    if (target == null) {
      if (dash.targetError != null) {
        return DashboardInlineError(message: 'Monthly target unavailable. ${dash.targetError}', onRetry: dash.load);
      }
      return const SizedBox.shrink();
    }

    final percent = target.progressPercent;
    final style = TargetProgressMeter.styleFor(percent);
    final monthDate = target.monthDate;

    return DashboardCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          DashboardCardHeader(
            title: 'Monthly target',
            subtitle: monthDate == null ? target.month : Formatters.monthYear(monthDate),
            icon: Icons.flag_rounded,
            trailing: StatusPill(
              label: style.label,
              icon: style.icon,
              foreground: style.ink,
              background: style.track,
            ),
          ),
          const SizedBox(height: 14),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Text(
                Formatters.inr(target.achieved),
                style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 2),
                  child: Text(
                    'of ${Formatters.inr(target.amount)}',
                    style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.textMuted),
                  ),
                ),
              ),
              Text(
                '${percent.round()}%',
                style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
            ],
          ),
          const SizedBox(height: 10),
          TargetProgressMeter(percent: percent),
        ],
      ),
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Staff (restricted)
  // ═══════════════════════════════════════════════════════════════════════

  Widget _buildRestrictedNotice() {
    return DashboardCard(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: AppColors.surfaceSecondary,
              borderRadius: BorderRadius.circular(12),
            ),
            child: const Icon(Icons.lock_outline_rounded, color: AppColors.textSecondary, size: 22),
          ),
          const SizedBox(width: 14),
          const Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Dashboard data is hidden for staff accounts',
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
                ),
                SizedBox(height: 4),
                Text(
                  'For data security, booking figures, revenue and patient activity are visible '
                  'only to your account owner. You can still register new patients from here.',
                  style: TextStyle(fontSize: 12, height: 1.4, color: AppColors.textMuted),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Workspaces + latest bookings
  // ═══════════════════════════════════════════════════════════════════════

  List<Widget> _buildWorkspaces(DashboardAccess access, bool canUseAdminTools, DashboardProvider dash) {
    final showCount = access != DashboardAccess.restricted && dash.hasRecentData;
    return [
      const DashboardSectionLabel('CORE WORKSPACES'),
      const SizedBox(height: 12),
      _actionTile(
        icon: Icons.format_list_bulleted_rounded,
        iconBg: AppColors.primaryLight,
        iconColor: AppColors.primary,
        title: 'List Bookings',
        subtitle: access == DashboardAccess.franchisee
            ? 'Your bookings, statuses, barcodes, receipts & completed PDF downloads'
            : 'All bookings, statuses, barcodes, receipts & completed PDF downloads',
        badgeText: showCount ? '${Formatters.count(dash.bookingTotal)} Cases' : null,
        onTap: _openListBookings,
      ),
      const SizedBox(height: 12),

      // Cases & Report Management (admin actors only)
      if (canUseAdminTools) ...[
        _actionTile(
          icon: Icons.assignment_turned_in_rounded,
          iconBg: const Color(0xFFEDE9FE),
          iconColor: const Color(0xFF7C3AED),
          title: 'All Cases & Lab Reports',
          subtitle: 'Enter test parameters, preview assigned report format & sign off reports',
          badgeText: 'Admin Only',
          badgeColor: const Color(0xFF7C3AED),
          onTap: () {
            Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => const AllCasesScreen()),
            );
          },
        ),
        const SizedBox(height: 12),
      ],
    ];
  }

  List<Widget> _buildRecentBookings(DashboardProvider dash, {required bool isAdmin}) {
    final bookings = dash.recentBookings;
    final Widget body;

    if (!dash.hasRecentData && dash.isRecentLoading) {
      body = const Center(
        child: Padding(
          padding: EdgeInsets.all(24),
          child: CircularProgressIndicator(),
        ),
      );
    } else if (!dash.hasRecentData && dash.recentError != null) {
      body = DashboardInlineError(message: 'Could not load bookings. ${dash.recentError}', onRetry: dash.load);
    } else if (bookings.isEmpty) {
      body = Container(
        width: double.infinity,
        padding: const EdgeInsets.all(24),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: AppColors.border),
        ),
        child: Column(
          children: [
            const Icon(Icons.inbox_rounded, size: 40, color: AppColors.textLight),
            const SizedBox(height: 8),
            const Text(
              'No recent bookings found',
              style: TextStyle(fontWeight: FontWeight.w600, color: AppColors.textSecondary),
            ),
            const SizedBox(height: 4),
            TextButton(
              onPressed: _openNewBooking,
              child: const Text('+ Register First Patient'),
            ),
          ],
        ),
      );
    } else {
      body = Column(
        children: bookings.map((b) => _recentBookingCard(b, isAdmin: isAdmin)).toList(),
      );
    }

    return [
      const SizedBox(height: 8),
      Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          const Text(
            'LATEST BOOKINGS',
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w800,
              color: AppColors.textMuted,
              letterSpacing: 0.6,
            ),
          ),
          TextButton(
            onPressed: _openListBookings,
            child: const Text('View All →', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
          ),
        ],
      ),
      const SizedBox(height: 4),
      body,
    ];
  }

  Widget _actionTile({
    required IconData icon,
    required Color iconBg,
    required Color iconColor,
    required String title,
    required String subtitle,
    String? badgeText,
    Color badgeColor = AppColors.primary,
    required VoidCallback onTap,
  }) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(18),
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: AppColors.border, width: 1.2),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.02),
              blurRadius: 10,
              offset: const Offset(0, 4),
            ),
          ],
        ),
        child: Row(
          children: [
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: iconBg,
                borderRadius: BorderRadius.circular(14),
              ),
              child: Icon(icon, color: iconColor, size: 24),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          title,
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w700,
                            color: AppColors.textPrimary,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (badgeText != null) ...[
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                          decoration: BoxDecoration(
                            color: badgeColor.withValues(alpha: 0.1),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            badgeText,
                            style: TextStyle(
                              fontSize: 10,
                              fontWeight: FontWeight.w700,
                              color: badgeColor,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 3),
                  Text(
                    subtitle,
                    style: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w400,
                      color: AppColors.textMuted,
                    ),
                  ),
                ],
              ),
            ),
            const Icon(Icons.chevron_right_rounded, color: AppColors.textLight),
          ],
        ),
      ),
    );
  }

  /// Builds a single Recent Booking card with strict status-aware action controls:
  /// - Download Report (PDF) is enabled ONLY when the report is completed / partially completed / signed off.
  /// - Enter Result (Admin only) opens the exact website labreport.html page.
  /// - Report Format (Admin only) is shown ONLY after the report has been signed off at least once.
  Widget _recentBookingCard(BookingModel b, {required bool isAdmin}) {
    final canDownload = b.isReportDownloadable;
    final showReportFormat = isAdmin && b.canShowReportFormat;

    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.border),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.02),
            blurRadius: 8,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Patient info header row with status badge
          Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: AppColors.primaryLight,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: const Center(
                  child: Icon(Icons.person_outline_rounded, color: AppColors.primary, size: 22),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      b.patientName,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w700,
                        color: AppColors.textPrimary,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${b.bookingId} • ${b.formattedAge} • ${b.formattedGender}',
                      style: const TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w500,
                        color: AppColors.textMuted,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              StatusBadge(status: b.status, isSignedOff: b.isSignedOff),
            ],
          ),
          const SizedBox(height: 10),
          const Divider(height: 1, color: AppColors.border),
          const SizedBox(height: 10),

          // Status-aware action buttons row
          Wrap(
            spacing: 8,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              // Report Download PDF button (only active when report is ready/signed off)
              if (canDownload)
                ElevatedButton.icon(
                  onPressed: () {
                    ReportDownloadSheet.show(
                      context,
                      bookingId: b.bookingId,
                      patientName: b.patientName,
                    );
                  },
                  icon: const Icon(Icons.download_rounded, size: 15),
                  label: const Text(
                    'Download Report PDF',
                    style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700),
                  ),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: AppColors.success,
                    foregroundColor: Colors.white,
                    elevation: 0,
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                  ),
                )
              else
                // Clear muted indicator for pending / non-ready reports (prevents broken downloads)
                InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () {
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(
                        content: Text(
                          'Report is not ready for download yet. Please complete and sign off the report first.',
                        ),
                        backgroundColor: AppColors.slateDark,
                        duration: Duration(seconds: 3),
                      ),
                    );
                  },
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                    decoration: BoxDecoration(
                      color: AppColors.surfaceSecondary,
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: AppColors.border),
                    ),
                    child: const Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.hourglass_empty_rounded, size: 14, color: AppColors.textMuted),
                        SizedBox(width: 5),
                        Text(
                          'Report Not Ready',
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                            color: AppColors.textMuted,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),

              // Admin-only: Enter Result opens the exact website labreport.html page
              if (isAdmin)
                OutlinedButton.icon(
                  onPressed: () {
                    Navigator.of(context).push(
                      MaterialPageRoute(
                        builder: (_) => EnterResultScreen(
                          bookingId: b.bookingId,
                          patientName: b.patientName,
                          doctorName: b.doctorName,
                          age: b.formattedAge,
                          gender: b.formattedGender,
                          phone: b.patientPhone,
                          status: b.status,
                          isSignedOff: b.isSignedOff,
                          bookingData: {
                            'patientName': b.patientName,
                            'bookingId': b.bookingId,
                            'year': b.year,
                            'gender': b.gender,
                            'doctorName': b.doctorName,
                            'date': b.date,
                          },
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.edit_note_rounded, size: 15),
                  label: const Text(
                    'Enter Result',
                    style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700),
                  ),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: AppColors.primary,
                    side: const BorderSide(color: AppColors.primary),
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                  ),
                ),

              // Admin-only: Report Format is visible ONLY after the report has been signed off
              if (showReportFormat)
                OutlinedButton.icon(
                  onPressed: () {
                    Navigator.of(context).push(
                      MaterialPageRoute(
                        builder: (_) => ReportFormatScreen(
                          bookingId: b.bookingId,
                          patientName: b.patientName,
                          doctorName: b.doctorName,
                          date: b.date,
                          isSignedOff: b.isSignedOff,
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.article_outlined, size: 15),
                  label: const Text(
                    'Report Format',
                    style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700),
                  ),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: AppColors.slateDark,
                    side: const BorderSide(color: AppColors.border),
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}
