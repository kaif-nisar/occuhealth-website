import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../providers/auth_provider.dart';
import '../services/auth_service.dart';
import '../theme/app_colors.dart';
import 'auth/login_screen.dart';
import 'dashboard/dashboard_screen.dart';

/// Verifies the stored session before anything else is shown:
/// * confirmed by the server  → the user's own portal
/// * missing / expired / not this account → login screen
/// * server unreachable       → retry here (never a portal that cannot load data)
class SplashScreen extends StatefulWidget {
  const SplashScreen({super.key});

  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen> with SingleTickerProviderStateMixin {
  late AnimationController _animController;
  late Animation<double> _fadeAnim;
  late Animation<double> _scaleAnim;

  String? _unreachableMessage;

  @override
  void initState() {
    super.initState();
    _animController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1000),
    );

    _fadeAnim = CurvedAnimation(parent: _animController, curve: Curves.easeIn);
    _scaleAnim = Tween<double>(begin: 0.85, end: 1.0).animate(
      CurvedAnimation(parent: _animController, curve: Curves.easeOutBack),
    );

    _animController.forward();
    _checkAuth();
  }

  Future<void> _checkAuth() async {
    if (_unreachableMessage != null) setState(() => _unreachableMessage = null);

    final auth = Provider.of<AuthProvider>(context, listen: false);
    final results = await Future.wait<Object?>([
      auth.restoreSession(),
      // Keep the brand animation on screen for a moment.
      Future<void>.delayed(const Duration(milliseconds: 900)),
    ]);
    if (!mounted) return;

    final result = results.first as SessionResult;
    switch (result.state) {
      case SessionState.authenticated:
        _replaceWith(const DashboardScreen());
        break;
      case SessionState.signedOut:
        _replaceWith(const LoginScreen());
        break;
      case SessionState.unreachable:
        setState(() => _unreachableMessage = result.message);
        break;
    }
  }

  void _replaceWith(Widget screen) {
    Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => screen));
  }

  @override
  void dispose() {
    _animController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final offlineMessage = _unreachableMessage;

    return Scaffold(
      backgroundColor: Colors.white,
      body: SafeArea(
        child: Center(
          child: FadeTransition(
            opacity: _fadeAnim,
            child: ScaleTransition(
              scale: _scaleAnim,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 32),
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    // Full-colour OccuHealth logo (made for light backgrounds)
                    Image.asset(
                      'assets/logo_full.png',
                      height: 72,
                      fit: BoxFit.contain,
                      errorBuilder: (_, __, ___) => const Icon(
                        Icons.local_hospital_rounded,
                        size: 56,
                        color: AppColors.primary,
                      ),
                    ),
                    const SizedBox(height: 16),
                    const Text(
                      'Diagnostic Laboratory & Health Network',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: AppColors.textMuted,
                      ),
                    ),
                    const SizedBox(height: 48),
                    if (offlineMessage == null)
                      const SizedBox(
                        width: 24,
                        height: 24,
                        child: CircularProgressIndicator(
                          strokeWidth: 2.5,
                          valueColor: AlwaysStoppedAnimation<Color>(AppColors.primary),
                        ),
                      )
                    else
                      _buildOfflineState(offlineMessage),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildOfflineState(String message) {
    return Column(
      children: [
        const Icon(Icons.wifi_off_rounded, size: 34, color: AppColors.textMuted),
        const SizedBox(height: 12),
        Text(
          message,
          textAlign: TextAlign.center,
          style: const TextStyle(fontSize: 13, height: 1.45, color: AppColors.textSecondary),
        ),
        const SizedBox(height: 20),
        SizedBox(
          width: double.infinity,
          height: 48,
          child: ElevatedButton.icon(
            onPressed: _checkAuth,
            icon: const Icon(Icons.refresh_rounded, size: 20),
            label: const Text('Try again', style: TextStyle(fontWeight: FontWeight.w700)),
          ),
        ),
        const SizedBox(height: 8),
        TextButton(
          onPressed: () => _replaceWith(const LoginScreen()),
          child: const Text('Go to sign in'),
        ),
      ],
    );
  }
}
