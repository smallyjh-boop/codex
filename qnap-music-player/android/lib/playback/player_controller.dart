import 'package:audio_service/audio_service.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../data/download_providers.dart';
import '../main.dart';
import '../session/session_controller.dart';

class PlayerSnapshot {
  const PlayerSnapshot({
    this.current,
    this.isPlaying = false,
    this.position = Duration.zero,
  });

  final MediaItem? current;
  final bool isPlaying;
  final Duration position;
}

final playerProvider =
    StateNotifierProvider<PlayerController, PlayerSnapshot>((ref) {
  return PlayerController(ref);
});

class PlayerController extends StateNotifier<PlayerSnapshot> {
  PlayerController(this.ref) : super(const PlayerSnapshot()) {
    final handler = ref.read(audioHandlerProvider);
    handler.mediaItem.listen((item) {
      state = PlayerSnapshot(
        current: item,
        isPlaying: handler.playbackState.value.playing,
        position: handler.playbackState.value.updatePosition,
      );
    });
    handler.playbackState.listen((playback) {
      state = PlayerSnapshot(
        current: handler.mediaItem.value,
        isPlaying: playback.playing,
        position: playback.updatePosition,
      );
    });
  }

  final Ref ref;

  Future<void> playTracks(List<MusicTrack> tracks, {int index = 0}) async {
    final source = ref.read(sourceProvider);
    if (source == null || tracks.isEmpty) return;
    final downloads = ref.read(downloadRepositoryProvider);
    final items = <MediaItem>[];
    for (final track in tracks) {
      final local = downloads == null ? null : await downloads.localFile(track);
      items.add(
        MediaItem(
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration: track.duration,
          artUri: track.coverArt == null
              ? null
              : source.coverUri(track.coverArt, size: 600),
          extras: {
            'url': local?.uri.toString() ??
                source.streamUri(track.id).toString(),
          },
        ),
      );
    }
    await ref
        .read(audioHandlerProvider)
        .setQueue(items, initialIndex: index);
  }

  Future<void> toggle() async {
    final handler = ref.read(audioHandlerProvider);
    if (handler.playbackState.value.playing) {
      await handler.pause();
    } else {
      await handler.play();
    }
  }

  Future<void> next() => ref.read(audioHandlerProvider).skipToNext();

  Future<void> previous() => ref.read(audioHandlerProvider).skipToPrevious();

  Future<void> seek(Duration position) =>
      ref.read(audioHandlerProvider).seek(position);
}
