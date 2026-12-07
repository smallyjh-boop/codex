import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/models.dart';
import '../../core/theme.dart';
import '../../playback/player_controller.dart';
import '../../data/download_providers.dart';
import '../../data/subsonic_source.dart';
import '../../session/library_providers.dart';
import '../../session/session_controller.dart';
import 'track_tile.dart';
import 'widgets.dart';

class AlbumPage extends ConsumerWidget {
  const AlbumPage({required this.album, super.key});

  final MusicAlbum album;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final detail = ref.watch(albumProvider(album.id));
    final source = ref.watch(sourceProvider);
    return Scaffold(
      appBar: AppBar(title: Text(album.name)),
      body: detail.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => ErrorView(
          message: '$error',
          retry: () => ref.invalidate(albumProvider(album.id)),
        ),
        data: (value) => ListView(
          padding: const EdgeInsets.fromLTRB(18, 12, 18, 28),
          children: [
            Center(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(20),
                child: album.coverArt == null || source == null
                    ? const SizedBox(
                        width: 260,
                        height: 260,
                        child: CoverFallback(),
                      )
                    : Image.network(
                        source.coverUri(album.coverArt, size: 900).toString(),
                        width: 260,
                        height: 260,
                        fit: BoxFit.cover,
                        errorBuilder: (_, __, ___) => const SizedBox(
                          width: 260,
                          height: 260,
                          child: CoverFallback(),
                        ),
                      ),
              ),
            ),
            const SizedBox(height: 24),
            Text(
              album.artist ?? '未知艺术家',
              style: const TextStyle(color: muted),
            ),
            const SizedBox(height: 8),
            FilledButton.icon(
              onPressed: value.tracks.isEmpty
                  ? null
                  : () => ref
                      .read(playerProvider.notifier)
                      .playTracks(value.tracks),
              icon: const Icon(Icons.play_arrow),
              label: const Text('播放整张专辑'),
            ),
            const SizedBox(height: 20),
            ...value.tracks.asMap().entries.map(
                  (entry) => TrackTile(
                    track: entry.value,
                    index: entry.key,
                    onTap: () => ref
                        .read(playerProvider.notifier)
                        .playTracks(value.tracks, index: entry.key),
                  ),
                ),
          ],
        ),
      ),
    );
  }

}
