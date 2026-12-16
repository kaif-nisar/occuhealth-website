import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:provider/provider.dart';
import 'providers/auth_provider.dart';
import 'providers/booking_provider.dart';
import 'providers/dashboard_provider.dart';
import 'providers/new_booking_provider.dart';
import 'screens/auth/login_screen.dart';
import 'screens/splash_screen.dart';
import 'services/api_client.dart';
import 'theme/app_theme.dart';

/// Root navigator, used to return to the login screen when a session ends by itself.
final GlobalKey<NavigatorState> appNavigatorKey = GlobalKey<NavigatorState>();

void main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Set system UI style (transparent status bar, dark icons)
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.dark,
      statusBarBrightness: Brightness.light,
      systemNavigationBarColor: Colors.white,
      systemNavigationBarIconBrightness: Brightness.dark,
    ),
  );

  runApp(const OccuHealthApp());
}

class OccuHealthApp extends StatefulWidget {
  const OccuHealthApp({super.key});

  @override
  State<OccuHealthApp> createState() => _OccuHealthAppState();
}

class _OccuHealthAppState extends State<OccuHealthApp> with WidgetsBindingObserver {
  final AuthProvider _auth = AuthProvider();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // An expired token is renewed (Remember me) or the user is sent to the login
    // screen; the app never stays inside a portal whose requests are all rejected.
    ApiClient.onUnauthorized = _auth.recoverFromUnauthorized;
    _auth.onSessionEnded = _returnToLogin;
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    ApiClient.onUnauthorized = null;
    _auth.onSessionEnded = null;
    _auth.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _auth.enforceSessionWindow();
    }
  }

  void _returnToLogin() {
    appNavigatorKey.currentState?.pushAndRemoveUntil(
      MaterialPageRoute(builder: (_) => const LoginScreen()),
      (_) => false,
    );
  }

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<AuthProvider>.value(value: _auth),
        // Data providers are bound to the signed-in account: they scope every request
        // to what that account may see and wipe their cache when the account changes.
        ChangeNotifierProxyProvider<AuthProvider, BookingProvider>(
          create: (_) => BookingProvider(),
          update: (_, auth, bookings) => (bookings ?? BookingProvider())..updateViewer(auth.user),
        ),
        ChangeNotifierProxyProvider<AuthProvider, DashboardProvider>(
          create: (_) => DashboardProvider(),
          update: (_, auth, dashboard) => (dashboard ?? DashboardProvider())..updateViewer(auth.user),
        ),
        ChangeNotifierProvider(create: (_) => NewBookingProvider()),
      ],
      child: MaterialApp(
        navigatorKey: appNavigatorKey,
        title: 'OccuHealth Diagnostics',
        debugShowCheckedModeBanner: false,
        theme: AppTheme.lightTheme,
        home: const SplashScreen(),
      ),
    );
  }
}
