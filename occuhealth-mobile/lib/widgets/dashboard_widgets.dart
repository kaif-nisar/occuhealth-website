import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../models/dashboard_models.dart';
import '../theme/app_colors.dart';
import '../utils/formatters.dart';

/// Shared card chrome for dashboard panels.
class DashboardCard extends StatelessWidget {
  final Widget child;
  final EdgeInsetsGeometry padding;

  const DashboardCard({super.key, required this.child, this.padding = const EdgeInsets.all(16)});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: padding,
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: AppColors.border),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.02),
            blurRadius: 10,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: child,
    );
  }
}

/// Uppercase section label used between dashboard blocks.
class DashboardSectionLabel extends StatelessWidget {
  final String text;
  final Widget? trailing;

  const DashboardSectionLabel(this.text, {super.key, this.trailing});

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Expanded(
          child: Text(
            text,
            style: const TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w800,
              color: AppColors.textMuted,
              letterSpacing: 0.6,
            ),
          ),
        ),
        if (trailing != null) trailing!,
      ],
    );
  }
}

/// Card title row: title, optional subtitle and trailing widget.
class DashboardCardHeader extends StatelessWidget {
  final String title;
  final String? subtitle;
  final IconData icon;
  final Widget? trailing;

  const DashboardCardHeader({
    super.key,
    required this.title,
    required this.icon,
    this.subtitle,
    this.trailing,
  });

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 18, color: AppColors.primary),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                title,
                style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
              if (subtitle != null) ...[
                const SizedBox(height: 2),
                Text(
                  subtitle!,
                  style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: AppColors.textMuted),
                ),
              ],
            ],
          ),
        ),
        if (trailing != null) trailing!,
      ],
    );
  }
}

/// KPI tile: label, value and an optional caption / signed delta.
/// The value uses text ink; the icon carries the accent colour.
class DashboardStatTile extends StatelessWidget {
  final String label;
  final String value;
  final IconData icon;
  final Color accent;
  final String? caption;
  final String? semanticValue;
  final int? deltaPercent;
  final String? deltaContext;

  const DashboardStatTile({
    super.key,
    required this.label,
    required this.value,
    required this.icon,
    required this.accent,
    this.caption,
    this.semanticValue,
    this.deltaPercent,
    this.deltaContext,
  });

  @override
  Widget build(BuildContext context) {
    final delta = deltaPercent;
    final deltaUp = (delta ?? 0) >= 0;
    final deltaColor = deltaUp ? AppColors.successDark : AppColors.dangerDark;

    return Semantics(
      container: true,
      label: '$label: ${semanticValue ?? value}${caption != null ? ', $caption' : ''}',
      child: ExcludeSemantics(
        child: Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: AppColors.border),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(6),
                    decoration: BoxDecoration(
                      color: accent.withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(9),
                    ),
                    child: Icon(icon, size: 16, color: accent),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: AppColors.textMuted),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              FittedBox(
                fit: BoxFit.scaleDown,
                alignment: Alignment.centerLeft,
                child: Text(
                  value,
                  style: const TextStyle(
                    fontSize: 22,
                    fontWeight: FontWeight.w800,
                    color: AppColors.textPrimary,
                    letterSpacing: -0.4,
                  ),
                ),
              ),
              const SizedBox(height: 4),
              if (delta != null)
                Row(
                  children: [
                    Icon(
                      deltaUp ? Icons.arrow_upward_rounded : Icons.arrow_downward_rounded,
                      size: 13,
                      color: deltaColor,
                    ),
                    const SizedBox(width: 2),
                    Flexible(
                      child: Text(
                        '${deltaUp ? '+' : ''}$delta% ${deltaContext ?? ''}'.trim(),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: deltaColor),
                      ),
                    ),
                  ],
                )
              else
                Text(
                  caption ?? '',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: AppColors.textMuted),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Inline error with a retry action (keeps the rest of the dashboard usable).
class DashboardInlineError extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;

  const DashboardInlineError({super.key, required this.message, required this.onRetry});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
      decoration: BoxDecoration(
        color: AppColors.dangerLight,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppColors.danger.withValues(alpha: 0.25)),
      ),
      child: Row(
        children: [
          const Icon(Icons.error_outline_rounded, size: 18, color: AppColors.dangerDark),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              message,
              style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.dangerDark),
            ),
          ),
          TextButton(
            onPressed: onRetry,
            child: const Text('Retry', style: TextStyle(fontWeight: FontWeight.w800)),
          ),
        ],
      ),
    );
  }
}

/// Small status pill: always icon + label, never colour alone.
class StatusPill extends StatelessWidget {
  final String label;
  final IconData icon;
  final Color foreground;
  final Color background;

  const StatusPill({
    super.key,
    required this.label,
    required this.icon,
    required this.foreground,
    required this.background,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(color: background, borderRadius: BorderRadius.circular(20)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 13, color: foreground),
          const SizedBox(width: 4),
          Text(label, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w800, color: foreground)),
        ],
      ),
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Revenue trend
// ═══════════════════════════════════════════════════════════════════════════

class TrendBar {
  final String axisLabel; // short label under the axis (e.g. "12 Dec", "Dec")
  final String fullLabel; // readout / table label (e.g. "12 Dec 2026", "December 2026")
  final double value;

  const TrendBar({required this.axisLabel, required this.fullLabel, required this.value});
}

class RevenueTrend {
  final String title;
  final String unit; // "days" | "months"
  final List<TrendBar> bars;

  const RevenueTrend({required this.title, required this.unit, required this.bars});

  double get total => bars.fold(0.0, (sum, b) => sum + b.value);

  static String _dayKey(DateTime d) =>
      '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  static String _monthKey(DateTime d) => '${d.year}-${d.month.toString().padLeft(2, '0')}';

  /// Builds a gap-free series for the active window: daily bars (max 30) for
  /// windows up to a month, otherwise monthly bars (max 12). Days or months with
  /// no bookings are plotted as zero so the time axis stays honest.
  /// Returns null when the window is a single day (a one-bar chart says nothing).
  static RevenueTrend? fromOverview(AdminDashboardData data, DashboardRange range) {
    final span = range.spanInDays;
    final endDay = DateTime(range.end.year, range.end.month, range.end.day);

    if (span != null && span <= 1) return null;

    if (span != null && span <= 31) {
      final values = {for (final p in data.dailyRevenue) p.label: p.value};
      final rangeStart = DateTime(range.start!.year, range.start!.month, range.start!.day);
      var start = DateTime(endDay.year, endDay.month, endDay.day - 29);
      if (rangeStart.isAfter(start)) start = rangeStart;
      final bars = <TrendBar>[];
      for (var d = start; !d.isAfter(endDay); d = DateTime(d.year, d.month, d.day + 1)) {
        bars.add(TrendBar(
          axisLabel: Formatters.shortDate(d),
          fullLabel: Formatters.date(d),
          value: values[_dayKey(d)] ?? 0,
        ));
      }
      return RevenueTrend(title: 'Daily revenue', unit: 'days', bars: bars);
    }

    final values = {for (final p in data.monthlyRevenue) p.label: p.value};
    final endMonth = DateTime(endDay.year, endDay.month);
    var startMonth = DateTime(endMonth.year, endMonth.month - 11);
    if (range.start != null) {
      final rangeStartMonth = DateTime(range.start!.year, range.start!.month);
      if (rangeStartMonth.isAfter(startMonth)) startMonth = rangeStartMonth;
    }
    final bars = <TrendBar>[];
    for (var m = startMonth; !m.isAfter(endMonth); m = DateTime(m.year, m.month + 1)) {
      bars.add(TrendBar(
        axisLabel: Formatters.shortMonth(m),
        fullLabel: Formatters.monthYear(m),
        value: values[_monthKey(m)] ?? 0,
      ));
    }
    if (bars.length < 2) return null;
    return RevenueTrend(title: 'Monthly revenue', unit: 'months', bars: bars);
  }
}

/// Single-series column chart. Tap a column to read its value; the latest
/// column is selected by default. "Show values" opens a plain table view so no
/// value is reachable only by tapping.
class RevenueBarChart extends StatefulWidget {
  final List<TrendBar> bars;
  final double plotHeight;

  const RevenueBarChart({super.key, required this.bars, this.plotHeight = 140});

  @override
  State<RevenueBarChart> createState() => _RevenueBarChartState();
}

class _RevenueBarChartState extends State<RevenueBarChart> {
  int? _selected;
  bool _showTable = false;

  @override
  void didUpdateWidget(covariant RevenueBarChart oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.bars.length != widget.bars.length) _selected = null;
  }

  @override
  Widget build(BuildContext context) {
    final bars = widget.bars;
    if (bars.isEmpty) return const SizedBox.shrink();

    final selectedIndex = (_selected ?? bars.length - 1).clamp(0, bars.length - 1);
    final selected = bars[selectedIndex];
    final maxValue = bars.fold<double>(0, (m, b) => math.max(m, b.value));
    final hasData = maxValue > 0;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // Readout: value leads, label follows.
        Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            Text(
              Formatters.inr(selected.value),
              style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.only(bottom: 2),
                child: Text(
                  selected.fullLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.textMuted),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 12),
        if (!hasData)
          Container(
            height: widget.plotHeight,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: AppColors.surfaceSecondary,
              borderRadius: BorderRadius.circular(12),
            ),
            child: const Text(
              'No revenue recorded in this period',
              style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.textMuted),
            ),
          )
        else
          _buildPlot(bars, maxValue, selectedIndex),
        const SizedBox(height: 6),
        _buildAxisLabels(bars),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(
            style: TextButton.styleFrom(
              padding: const EdgeInsets.symmetric(horizontal: 4),
              minimumSize: const Size(0, 36),
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed: () => setState(() => _showTable = !_showTable),
            icon: Icon(_showTable ? Icons.expand_less_rounded : Icons.table_rows_outlined, size: 16),
            label: Text(
              _showTable ? 'Hide values' : 'Show values',
              style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700),
            ),
          ),
        ),
        if (_showTable) _buildTable(bars),
      ],
    );
  }

  Widget _buildPlot(List<TrendBar> bars, double maxValue, int selectedIndex) {
    return SizedBox(
      height: widget.plotHeight,
      child: LayoutBuilder(
        builder: (context, constraints) {
          final slot = constraints.maxWidth / bars.length;
          // Thin marks: never wider than 24px, always leaving a 2px gap between neighbours.
          final barWidth = math.max(2.0, math.min(24.0, slot - 2));
          return Stack(
            children: [
              // Recessive hairline grid: top (max) and baseline.
              Positioned(
                left: 0,
                right: 0,
                top: 0,
                child: Container(height: 1, color: AppColors.border),
              ),
              Positioned(
                right: 0,
                top: 3,
                child: Text(
                  Formatters.inrCompact(maxValue),
                  style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: AppColors.textMuted),
                ),
              ),
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                child: Container(height: 1, color: AppColors.borderMedium),
              ),
              Positioned.fill(
                top: 18,
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    for (var i = 0; i < bars.length; i++)
                      Expanded(
                        child: Semantics(
                          button: true,
                          selected: i == selectedIndex,
                          label: '${bars[i].fullLabel}: ${Formatters.inr(bars[i].value)}',
                          child: GestureDetector(
                            behavior: HitTestBehavior.opaque, // the whole slot is the hit target
                            onTap: () => setState(() => _selected = i),
                            child: LayoutBuilder(
                              builder: (context, c) {
                                final h = bars[i].value <= 0 ? 0.0 : math.max(2.0, (bars[i].value / maxValue) * c.maxHeight);
                                return Align(
                                  alignment: Alignment.bottomCenter,
                                  child: AnimatedContainer(
                                    duration: const Duration(milliseconds: 220),
                                    curve: Curves.easeOutCubic,
                                    width: barWidth,
                                    height: h,
                                    decoration: BoxDecoration(
                                      color: i == selectedIndex ? AppColors.primaryDark : AppColors.primary,
                                      borderRadius: const BorderRadius.vertical(top: Radius.circular(4)),
                                    ),
                                  ),
                                );
                              },
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _buildAxisLabels(List<TrendBar> bars) {
    const style = TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: AppColors.textMuted);
    // Selective labels: first, middle and last only.
    final first = bars.first.axisLabel;
    final last = bars.last.axisLabel;
    final middle = bars.length >= 5 ? bars[bars.length ~/ 2].axisLabel : null;
    return Row(
      children: [
        Text(first, style: style),
        const Spacer(),
        if (middle != null) Text(middle, style: style),
        if (middle != null) const Spacer(),
        if (bars.length > 1) Text(last, style: style),
      ],
    );
  }

  Widget _buildTable(List<TrendBar> bars) {
    return Container(
      margin: const EdgeInsets.only(top: 4),
      decoration: BoxDecoration(
        color: AppColors.surfaceSecondary,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        children: [
          for (final bar in bars.reversed)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      bar.fullLabel,
                      style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.textSecondary),
                    ),
                  ),
                  Text(
                    Formatters.inr(bar.value),
                    style: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: AppColors.textPrimary,
                      fontFeatures: [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

/// Horizontal ranked bars (single series): name above, count at the bar tip.
class RankedBarList extends StatelessWidget {
  final List<LabeledValue> items;
  final String Function(double value) formatValue;

  const RankedBarList({super.key, required this.items, required this.formatValue});

  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) return const SizedBox.shrink();
    final maxValue = items.fold<double>(0, (m, i) => math.max(m, i.value));

    return Column(
      children: [
        for (final item in items)
          Semantics(
            label: '${item.label}: ${formatValue(item.value)}',
            child: ExcludeSemantics(
              child: Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.label.isEmpty ? 'Unnamed test' : item.label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: AppColors.textPrimary),
                    ),
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        Expanded(
                          child: LayoutBuilder(
                            builder: (context, c) {
                              final w = maxValue <= 0 ? 0.0 : math.max(4.0, (item.value / maxValue) * c.maxWidth);
                              return Align(
                                alignment: Alignment.centerLeft,
                                child: Container(
                                  width: w,
                                  height: 8,
                                  decoration: const BoxDecoration(
                                    color: AppColors.primary,
                                    borderRadius: BorderRadius.horizontal(right: Radius.circular(4)),
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                        const SizedBox(width: 10),
                        Text(
                          formatValue(item.value),
                          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.textSecondary),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// Target meter: the fill carries the state; the track is a lighter step of the same hue.
class TargetProgressMeter extends StatelessWidget {
  final double percent; // unclamped

  const TargetProgressMeter({super.key, required this.percent});

  static ({Color fill, Color track, Color ink, IconData icon, String label}) styleFor(double percent) {
    if (percent >= 100) {
      return (
        fill: AppColors.success,
        track: AppColors.successLight,
        ink: AppColors.successDark,
        icon: Icons.verified_rounded,
        label: 'Target achieved',
      );
    }
    if (percent >= 75) {
      return (
        fill: AppColors.primary,
        track: AppColors.primarySoft,
        ink: AppColors.primaryDark,
        icon: Icons.trending_up_rounded,
        label: 'On track',
      );
    }
    if (percent >= 50) {
      return (
        fill: AppColors.warning,
        track: AppColors.warningLight,
        ink: AppColors.warningDark,
        icon: Icons.schedule_rounded,
        label: 'Keep going',
      );
    }
    return (
      fill: AppColors.danger,
      track: AppColors.dangerLight,
      ink: AppColors.dangerDark,
      icon: Icons.error_outline_rounded,
      label: 'Behind target',
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = styleFor(percent);
    final fraction = (percent / 100).clamp(0.0, 1.0);
    return Semantics(
      label: 'Target progress ${percent.round()} percent, ${s.label}',
      child: ExcludeSemantics(
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: SizedBox(
            height: 10,
            width: double.infinity,
            child: Stack(
              children: [
                Positioned.fill(child: ColoredBox(color: s.track)),
                FractionallySizedBox(
                  widthFactor: fraction,
                  child: Container(
                    decoration: BoxDecoration(color: s.fill, borderRadius: BorderRadius.circular(8)),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
