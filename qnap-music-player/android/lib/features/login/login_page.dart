import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme.dart';
import '../../session/session_controller.dart';

class LoginPage extends ConsumerStatefulWidget {
  const LoginPage({super.key});

  @override
  ConsumerState<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends ConsumerState<LoginPage> {
  final _formKey = GlobalKey<FormState>();
  final _server = TextEditingController(text: 'http://');
  final _username = TextEditingController();
  final _password = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _server.dispose();
    _username.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider);
    final bottom = MediaQuery.paddingOf(context).bottom;
    return Scaffold(
      body: DecoratedBox(
        decoration: const BoxDecoration(
          gradient: RadialGradient(
            center: Alignment(1.1, -1.1),
            radius: 1.35,
            colors: [Color(0x2618ef5a), bg],
          ),
        ),
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: EdgeInsets.fromLTRB(22, 28, 22, bottom + 28),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 480),
                child: Form(
                  key: _formKey,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const _RecordMark(),
                      const SizedBox(height: 34),
                      const Text(
                        'PRIVATE LIBRARY',
                        style: TextStyle(
                          color: accent,
                          fontSize: 11,
                          fontWeight: FontWeight.w800,
                          letterSpacing: 2,
                        ),
                      ),
                      const SizedBox(height: 12),
                      const Text(
                        '连接音乐库',
                        style: TextStyle(
                          fontSize: 38,
                          fontWeight: FontWeight.w800,
                          letterSpacing: -1.5,
                        ),
                      ),
                      const SizedBox(height: 9),
                      const Text(
                        '登录自己的 Subsonic 兼容服务。',
                        style: TextStyle(color: muted),
                      ),
                      const SizedBox(height: 28),
                      TextFormField(
                        controller: _server,
                        keyboardType: TextInputType.url,
                        textInputAction: TextInputAction.next,
                        decoration: const InputDecoration(
                          labelText: '服务器地址',
                          hintText: 'http://192.168.1.10:4533',
                        ),
                        validator: (value) {
                          final candidate = value?.trim() ?? '';
                          if (!candidate.startsWith('http://') &&
                              !candidate.startsWith('https://')) {
                            return '请输入 HTTP 或 HTTPS 地址';
                          }
                          return null;
                        },
                      ),
                      const SizedBox(height: 16),
                      TextFormField(
                        controller: _username,
                        textInputAction: TextInputAction.next,
                        decoration: const InputDecoration(labelText: '用户名'),
                        validator: (value) => (value?.trim().isEmpty ?? true)
                            ? '请输入用户名'
                            : null,
                      ),
                      const SizedBox(height: 16),
                      TextFormField(
                        controller: _password,
                        obscureText: _obscure,
                        onFieldSubmitted: (_) => _submit(),
                        decoration: InputDecoration(
                          labelText: '密码',
                          suffixIcon: IconButton(
                            onPressed: () => setState(() => _obscure = !_obscure),
                            icon: Icon(
                              _obscure
                                  ? Icons.visibility_outlined
                                  : Icons.visibility_off_outlined,
                            ),
                          ),
                        ),
                        validator: (value) =>
                            (value?.isEmpty ?? true) ? '请输入密码' : null,
                      ),
                      if (session.error != null) ...[
                        const SizedBox(height: 15),
                        Text(
                          session.error!,
                          style: const TextStyle(color: Color(0xffff8a79)),
                        ),
                      ],
                      const SizedBox(height: 22),
                      FilledButton(
                        onPressed: session.isLoading ? null : _submit,
                        child: session.isLoading
                            ? const SizedBox.square(
                                dimension: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: accentInk,
                                ),
                              )
                            : const Text('进入音乐库'),
                      ),
                      const SizedBox(height: 18),
                      const Text(
                        '凭据保存在系统安全存储中，密码不会写入日志。',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: muted, fontSize: 12),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  void _submit() {
    if (!(_formKey.currentState?.validate() ?? false)) return;
    ref.read(sessionProvider.notifier).signIn(
          baseUrl: _server.text,
          username: _username.text,
          password: _password.text,
        );
  }
}

class _RecordMark extends StatelessWidget {
  const _RecordMark();

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        width: 76,
        height: 76,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: const Color(0xff0b0c0a),
          border: Border.all(color: const Color(0x3318ef5a)),
          boxShadow: const [
            BoxShadow(color: Color(0x3318ef5a), blurRadius: 32),
          ],
        ),
        child: Center(
          child: Container(
            width: 28,
            height: 28,
            decoration: const BoxDecoration(
              shape: BoxShape.circle,
              color: accent,
            ),
            child: const Center(
              child: SizedBox(
                width: 8,
                height: 8,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: bg,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
