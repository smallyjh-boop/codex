import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/models.dart';
import '../../core/theme.dart';
import '../../data/download_providers.dart';

class TrackTile extends ConsumerWidget {
  const TrackTile({
    required this.track,
    required this.onTap,
    this.index,
    super.key,
  });

  final MusicTrack track;
  final int? index;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final progress = ref.watch(downloadProgressProvider(track.id));
    final isReady = progress.status == DownloadStatus.ready;
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 2),
      leading: SizedBox(
        width: 30,
        child: index == null
            ? const Icon(Icons.music_note, color: muted)
            : Text(
                '${index! + 1}'.padLeft(2, '0'),
                style: const TextStyle(color: muted),
              ),
      ),
      title: Text(track.title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: Text(
        track.artist,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      trailing: IconButton(
        tooltip: isReady ? '删除下载' : '下载到本机',
        onPressed: progress.status == DownloadStatus.downloading
            ? null
            : () async {
                final controller =
                    ref.read(downloadProgressProvider(track.id).notifier);
                if (isReady) {
                  await controller.delete();
                } else {
                  await controller.download(track);
                }
                ref.invalidate(cacheStatsProvider);
              },
        icon: progress.status == DownloadStatus.downloading
            ? const SizedBox.square(
                dimension: 19,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : Icon(
                isReady ? Icons.download_done : Icons.download_outlined,
                color: isReady ? accent : null,
              ),
      ),
      onTap: onTap,
    );
  }
}
