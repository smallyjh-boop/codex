class MusicAlbum {
  const MusicAlbum({
    required this.id,
    required this.name,
    this.artist,
    this.coverArt,
    this.songCount,
    this.year,
  });

  final String id;
  final String name;
  final String? artist;
  final String? coverArt;
  final int? songCount;
  final int? year;
}

class MusicTrack {
  const MusicTrack({
    required this.id,
    required this.title,
    required this.artist,
    required this.album,
    required this.albumId,
    required this.coverArt,
    required this.duration,
    required this.suffix,
    required this.size,
    this.track,
  });

  final String id;
  final String title;
  final String artist;
  final String album;
  final String albumId;
  final String? coverArt;
  final Duration duration;
  final String? suffix;
  final int? size;
  final int? track;

  MusicTrack copyWith({
    String? id,
    String? title,
    String? artist,
    String? album,
    String? albumId,
    String? coverArt,
    Duration? duration,
    String? suffix,
    int? size,
    int? track,
  }) {
    return MusicTrack(
      id: id ?? this.id,
      title: title ?? this.title,
      artist: artist ?? this.artist,
      album: album ?? this.album,
      albumId: albumId ?? this.albumId,
      coverArt: coverArt ?? this.coverArt,
      duration: duration ?? this.duration,
      suffix: suffix ?? this.suffix,
      size: size ?? this.size,
      track: track ?? this.track,
    );
  }
}

class AlbumDetail {
  const AlbumDetail({required this.album, required this.tracks});

  final MusicAlbum album;
  final List<MusicTrack> tracks;
}

class SearchResult {
  const SearchResult({
    required this.albums,
    required this.tracks,
    required this.artists,
  });

  final List<MusicAlbum> albums;
  final List<MusicTrack> tracks;
  final List<String> artists;
}

class ServerSettings {
  const ServerSettings({
    required this.baseUrl,
    required this.username,
    required this.password,
  });

  final String baseUrl;
  final String username;
  final String password;
}
