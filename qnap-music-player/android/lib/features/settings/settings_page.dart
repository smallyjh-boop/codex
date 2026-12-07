import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme.dart';
import '../../data/db.dart';
import '../../data/download_providers.dart';
import '../../session/session_controller.dart';

class SettingsPage extends ConsumerWidget {
  const SettingsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final settings = ref.watch(sessionProvider).settings;
    final cache = ref.watch(cacheStatsProvider);
    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: ListView(
        padding: const EdgeInsets.all(18),
        children: [
          Container(
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              color: surface,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: line),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '服务器',
                  style: TextStyle(color: muted, fontSize: 12),
                ),
                const SizedBox(height: 6),
                Text(
                  settings?.baseUrl ?? '',
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 5),
                Text(
                  settings?.username ?? '',
                  style: const TextStyle(color: muted),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          const ListTile(
            contentPadding: EdgeInsets.zero,
            leading: Icon(Icons.storage_outlined),
            title: Text('缓存空间'),
            subtitle: Text('固定下载不会被普通缓存清理'),
          ),
          cache.when(
            loading: () => const ListTile(
              title: Text('正在统计缓存'),
            ),
            error: (_, __) => const ListTile(
              title: Text('无法读取缓存信息'),
            ),
            data: (value) {
              final mb = value.bytes / 1024 / 1024;
              return ListTile(
                contentPadding: EdgeInsets.zero,
                leading: const Icon(Icons.download_done),
                title: Text('${value.files} 个已下载文件'),
                subtitle: Text('${mb.toStringAsFixed(1)} MB'),
              );
            },
          ),
          OutlinedButton(
            onPressed: () async {
              final db = ref.read(musicDatabaseProvider);
              await clearUnpinnedDownloads(db);
              ref.invalidate(cacheStatsProvider);
            },
            child: const Text('清理普通缓存'),
          ),
          const SizedBox(height: 24),
          OutlinedButton(
            onPressed: () => ref.read(sessionProvider.notifier).signOut(),
            child: const Text('断开服务器'),
          ),
        ],
      ),
    );
  }
}
