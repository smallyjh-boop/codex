import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme.dart';
import '../../session/library_providers.dart';
import 'album_page.dart';
import 'widgets.dart';

class LibraryPage extends ConsumerWidget {
  const LibraryPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final albums = ref.watch(recentAlbumsProvider);
    return Scaffold(
      appBar: AppBar(
        title: const Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'QNAP MUSIC',
              style: TextStyle(
                fontSize: 11,
                color: accent,
                letterSpacing: 1.8,
              ),
            ),
            Text(
              '最近添加',
              style: TextStyle(fontSize: 23, fontWeight: FontWeight.w800),
            ),
          ],
        ),
      ),
      body: albums.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => ErrorView(
          message: '$error',
          retry: () => ref.invalidate(recentAlbumsProvider),
        ),
        data: (value) {
          if (value.isEmpty) {
            return const Center(child: Text('曲库里还没有专辑'));
          }
          return RefreshIndicator(
            onRefresh: () async {
              ref.invalidate(recentAlbumsProvider);
              await ref.read(recentAlbumsProvider.future);
            },
            child: GridView.builder(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 28),
                  gridDelegate:
                      const SliverGridDelegateWithMaxCrossAxisExtent(
                    maxCrossAxisExtent: 220,
                    mainAxisSpacing: 20,
                    crossAxisSpacing: 14,
                    childAspectRatio: 0.75,
                  ),
                  itemCount: value.length,
                  itemBuilder: (context, index) {
                    final album = value[index];
                    return AlbumCard(
                      album: album,
                      onTap: () => Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => AlbumPage(album: album),
                        ),
                      ),
                    );
                  },
                ),
          );
        },
      ),
    );
  }
}
