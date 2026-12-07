import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme.dart';
import '../../playback/player_controller.dart';
import '../../session/library_providers.dart';
import '../library/album_page.dart';
import '../library/widgets.dart';

class SearchPage extends ConsumerStatefulWidget {
  const SearchPage({super.key});

  @override
  ConsumerState<SearchPage> createState() => _SearchPageState();
}

class _SearchPageState extends ConsumerState<SearchPage> {
  final _controller = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final results = _query.isEmpty ? null : ref.watch(searchProvider(_query));
    return Scaffold(
      appBar: AppBar(title: const Text('搜索')),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
            child: TextField(
              controller: _controller,
              textInputAction: TextInputAction.search,
              onSubmitted: (value) => setState(() => _query = value.trim()),
              decoration: const InputDecoration(
                hintText: '歌曲、专辑或艺术家',
                prefixIcon: Icon(Icons.search),
              ),
            ),
          ),
          Expanded(
            child: results == null
                ? const Center(
                    child: Text(
                      '搜索你的私人曲库',
                      style: TextStyle(color: muted),
                    ),
                  )
                : results.when(
                    loading: () =>
                        const Center(child: CircularProgressIndicator()),
                    error: (error, _) => ErrorView(
                      message: '$error',
                      retry: () => ref.invalidate(searchProvider(_query)),
                    ),
                    data: (value) {
                      if (value.albums.isEmpty &&
                          value.tracks.isEmpty &&
                          value.artists.isEmpty) {
                        return const Center(child: Text('没有匹配结果'));
                      }
                      return ListView(
                        padding: const EdgeInsets.all(16),
                        children: [
                          if (value.tracks.isNotEmpty) ...[
                            const _SectionTitle('歌曲'),
                            ...value.tracks.asMap().entries.map(
                                  (entry) => ListTile(
                                    contentPadding: EdgeInsets.zero,
                                    title: Text(entry.value.title),
                                    subtitle: Text(
                                      '${entry.value.artist} · ${entry.value.album}',
                                    ),
                                    onTap: () => ref
                                        .read(playerProvider.notifier)
                                        .playTracks(
                                          value.tracks,
                                          index: entry.key,
                                        ),
                                  ),
                                ),
                          ],
                          if (value.albums.isNotEmpty) ...[
                            const _SectionTitle('专辑'),
                            ...value.albums.map(
                              (album) => ListTile(
                                contentPadding: EdgeInsets.zero,
                                leading: const CircleAvatar(
                                  backgroundColor: surfaceHigh,
                                  child: Icon(Icons.album, color: accent),
                                ),
                                title: Text(album.name),
                                subtitle: Text(album.artist ?? ''),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => AlbumPage(album: album),
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ],
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}

class _SectionTitle extends StatelessWidget {
  const _SectionTitle(this.value);

  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 8),
      child: Text(
        value,
        style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800),
      ),
    );
  }
}
