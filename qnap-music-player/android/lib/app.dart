import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/theme.dart';
import 'session/session_controller.dart';
import 'features/login/login_page.dart';
import 'features/shell/main_shell.dart';

class QnapMusicApp extends ConsumerStatefulWidget {
  const QnapMusicApp({super.key});

  @override
  ConsumerState<QnapMusicApp> createState() => _QnapMusicAppState();
}

class _QnapMusicAppState extends ConsumerState<QnapMusicApp> {
  @override
  void initState() {
    super.initState();
    Future.microtask(() => ref.read(sessionProvider.notifier).restore());
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider);
    return MaterialApp(
      title: 'QNAP Music',
      debugShowCheckedModeBanner: false,
      theme: qnapTheme(),
      home: AnimatedSwitcher(
        duration: const Duration(milliseconds: 260),
        child: session.isAuthenticated
            ? const MainShell(key: ValueKey('library'))
            : const LoginPage(key: ValueKey('login')),
      ),
    );
  }
}
