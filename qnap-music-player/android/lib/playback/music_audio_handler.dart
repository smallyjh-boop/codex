import 'package:audio_service/audio_service.dart';
import 'package:just_audio/just_audio.dart';

class MusicAudioHandler extends BaseAudioHandler
    with QueueHandler, SeekHandler {
  MusicAudioHandler({required this.justAudio}) {
    justAudio.playbackEventStream.listen(
      (event) {
        playbackState.add(
          playbackState.value.copyWith(
            controls: [
              MediaControl.skipToPrevious,
              if (justAudio.playing)
                MediaControl.pause
              else
                MediaControl.play,
              MediaControl.skipToNext,
            ],
            systemActions: const {MediaAction.seek},
            androidCompactActionIndices: const [0, 1, 2],
            processingState: _processingState(justAudio.processingState),
            playing: justAudio.playing,
            updatePosition: justAudio.position,
            bufferedPosition: justAudio.bufferedPosition,
            speed: justAudio.speed,
          ),
        );
      },
      onError: (Object error, StackTrace stack) {},
    );
    justAudio.playerStateStream.listen((playerState) {
      if (playerState.processingState != ProcessingState.completed) return;
      skipToNext();
    });
  }

  final AudioPlayer justAudio;
  int _queueIndex = 0;

  Future<void> setQueue(
    List<MediaItem> items, {
    int initialIndex = 0,
    bool play = true,
  }) async {
    queue.add(items);
    await skipToQueueItem(initialIndex);
    if (play) await justAudio.play();
  }

  @override
  Future<void> play() => justAudio.play();

  @override
  Future<void> pause() => justAudio.pause();

  @override
  Future<void> stop() async {
    await justAudio.stop();
    await super.stop();
  }

  @override
  Future<void> seek(Duration position) => justAudio.seek(position);

  @override
  Future<void> skipToNext() async {
    if (queue.value.isEmpty) return;
    if (_queueIndex >= queue.value.length - 1) {
      await justAudio.pause();
      await justAudio.seek(Duration.zero);
      return;
    }
    final next = _queueIndex + 1;
    await skipToQueueItem(next);
  }

  @override
  Future<void> skipToPrevious() async {
    if (queue.value.isEmpty) return;
    final previous = _queueIndex <= 0 ? queue.value.length - 1 : _queueIndex - 1;
    await skipToQueueItem(previous);
  }

  @override
  Future<void> skipToQueueItem(int index) async {
    if (index < 0 || index >= queue.value.length) return;
    _queueIndex = index;
    final item = queue.value[index];
    mediaItem.add(item);
    await justAudio.setAudioSource(
      AudioSource.uri(Uri.parse(item.extras!['url'] as String)),
    );
    if (justAudio.playing) await justAudio.play();
  }

  AudioProcessingState _processingState(ProcessingState state) {
    return switch (state) {
      ProcessingState.idle => AudioProcessingState.idle,
      ProcessingState.loading => AudioProcessingState.loading,
      ProcessingState.buffering => AudioProcessingState.buffering,
      ProcessingState.ready => AudioProcessingState.ready,
      ProcessingState.completed => AudioProcessingState.completed,
    };
  }
}
