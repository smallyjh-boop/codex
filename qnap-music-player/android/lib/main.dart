import 'package:audio_service/audio_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:just_audio/just_audio.dart';

import 'app.dart';
import 'playback/music_audio_handler.dart';
import 'session/session_controller.dart';

final audioHandlerProvider = Provider<MusicAudioHandler>((ref) {
  throw UnimplementedError('Overridden in main');
});

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  final handler = await AudioService.init(
    builder: () => MusicAudioHandler(justAudio: AudioPlayer()),
    config: const AudioServiceConfig(
      androidNotificationChannelId: 'dev.qnapmusic.playback',
      androidNotificationChannelName: '音乐播放',
      androidNotificationOngoing: true,
      androidStopForegroundOnPause: true,
    ),
  );

  runApp(
    ProviderScope(
      overrides: [
        audioHandlerProvider.overrideWithValue(handler),
      ],
      child: const QnapMusicApp(),
    ),
  );
}
    ProviderScope(
      overrides: [
        audioHandlerProvider.overrideWithValue(handler),
      ],
      child: const QnapMusicApp(),
    ),
  );
}
