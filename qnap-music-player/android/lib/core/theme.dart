import 'package:flutter/material.dart';

const bg = Color(0xff111310);
const surface = Color(0xff191c17);
const surfaceHigh = Color(0xff242920);
const line = Color(0x1ff2f4ea);
const text = Color(0xfff2f4ea);
const muted = Color(0xff9da497);
const accent = Color(0xffb7ef5a);
const accentInk = Color(0xff12170b);

ThemeData qnapTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: accent,
    brightness: Brightness.dark,
  ).copyWith(
    primary: accent,
    onPrimary: accentInk,
    surface: surface,
    onSurface: text,
  );

  return ThemeData(
    colorScheme: scheme,
    scaffoldBackgroundColor: bg,
    useMaterial3: true,
    fontFamily: 'sans',
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: const Color(0xff11140f),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(13),
        borderSide: const BorderSide(color: line),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(13),
        borderSide: const BorderSide(color: line),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(13),
        borderSide: const BorderSide(color: accent, width: 1.4),
      ),
      labelStyle: const TextStyle(color: muted),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size.fromHeight(52),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(13)),
        textStyle: const TextStyle(fontWeight: FontWeight.w800),
      ),
    ),
    navigationBarTheme: const NavigationBarThemeData(
      backgroundColor: Color(0xff131611),
      indicatorColor: Color(0xff2a3420),
    ),
    snackBarTheme: SnackBarThemeData(
      backgroundColor: surfaceHigh,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      behavior: SnackBarBehavior.floating,
    ),
  );
}
