import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../core/models.dart';
import '../data/subsonic_source.dart';

class SessionState {
  const SessionState({
    required this.isAuthenticated,
    this.settings,
    this.error,
    this.isLoading = false,
  });

  final bool isAuthenticated;
  final ServerSettings? settings;
  final String? error;
  final bool isLoading;

  SessionState copyWith({
    bool? isAuthenticated,
    ServerSettings? settings,
    String? error,
    bool? isLoading,
  }) {
    return SessionState(
      isAuthenticated: isAuthenticated ?? this.isAuthenticated,
      settings: settings ?? this.settings,
      error: error,
      isLoading: isLoading ?? this.isLoading,
    );
  }
}

final sessionProvider =
    StateNotifierProvider<SessionController, SessionState>((ref) {
  return SessionController();
});

final sourceProvider = Provider<SubsonicSource?>((ref) {
  final settings = ref.watch(sessionProvider).settings;
  return settings == null ? null : SubsonicSource(settings: settings);
});

class SessionController extends StateNotifier<SessionState> {
  SessionController() : super(const SessionState(isAuthenticated: false));

  final _storage = const FlutterSecureStorage(
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
  );

  Future<void> signIn({
    required String baseUrl,
    required String username,
    required String password,
  }) async {
    state = state.copyWith(isLoading: true);
    try {
      var normalized = baseUrl.trim();
      if (!normalized.startsWith('http://') &&
          !normalized.startsWith('https://')) {
        normalized = 'http://$normalized';
      }
      normalized = normalized.replaceFirst(RegExp(r'/+$'), '');

      final settings = ServerSettings(
        baseUrl: normalized,
        username: username.trim(),
        password: password,
      );
      await SubsonicSource(settings: settings).ping();
      await _storage.write(key: 'server_url', value: normalized);
      await _storage.write(key: 'username', value: username.trim());
      await _storage.write(key: 'password', value: password);
      state = SessionState(
        isAuthenticated: true,
        settings: settings,
      );
    } catch (error) {
      state = SessionState(
        isAuthenticated: false,
        error: '$error',
      );
    }
  }

  Future<void> restore() async {
    final server = await _storage.read(key: 'server_url');
    final username = await _storage.read(key: 'username');
    final password = await _storage.read(key: 'password');
    if (server == null || username == null || password == null) return;
    await signIn(
      baseUrl: server,
      username: username,
      password: password,
    );
  }

  Future<void> signOut() async {
    await _storage.deleteAll();
    state = const SessionState(isAuthenticated: false);
  }
}
