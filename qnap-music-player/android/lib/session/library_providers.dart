import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import 'session_controller.dart';

final recentAlbumsProvider = FutureProvider<List<MusicAlbum>>((ref) async {
  final source = ref.watch(sourceProvider);
  if (source == null) return const [];
  return source.recentAlbums();
});

final albumProvider =
    FutureProvider.family<AlbumDetail, String>((ref, albumId) async {
  final source = ref.watch(sourceProvider);
  if (source == null) throw StateError('Not connected');
  return source.album(albumId);
});

final searchProvider =
    FutureProvider.family<SearchResult, String>((ref, query) async {
  final source = ref.watch(sourceProvider);
  if (source == null) throw StateError('Not connected');
  return source.search(query);
});
