# Called from JavaScript by name.
-keepclassmembers class dev.qnapmusic.app.Bridge {
    @android.webkit.JavascriptInterface <methods>;
}

# The app shows on the screen where it stopped; that has to be readable.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable
