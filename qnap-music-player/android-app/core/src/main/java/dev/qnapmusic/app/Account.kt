package dev.qnapmusic.app

import android.content.Context
import android.net.Uri

/** The NAS login: a token made from the password, never the password itself. */
class Account(context: Context) {
    private val prefs = context.getSharedPreferences("auth", Context.MODE_PRIVATE)

    /** Surround sound comes as two channels, see server/convert.go. */
    @Volatile var stereo = false

    val signedIn: Boolean get() = !prefs.getString("t", "").isNullOrEmpty()
    val user: String get() = prefs.getString("u", "").orEmpty()
    val token: String get() = prefs.getString("t", "").orEmpty()
    val salt: String get() = prefs.getString("s", "").orEmpty()

    fun set(user: String, token: String, salt: String) {
        prefs.edit().putString("u", user).putString("t", token).putString("s", salt).apply()
    }

    fun clear() = prefs.edit().clear().apply()

    /** "/rest/<method>.view?…&u=…&t=…&s=…", to be opened through [Network]. */
    fun path(method: String, vararg params: Pair<String, String>): String =
        sign(Uri.Builder().path("/rest/$method.view").also { uri ->
            params.forEach { (key, value) -> uri.appendQueryParameter(key, value) }
        }).toString()

    /** The same as a "nas://" address for the player, see [NasDataSource]. */
    fun media(method: String, vararg params: Pair<String, String>): Uri =
        sign(Uri.Builder().scheme("nas").authority("nas").path("/$method.view").also { uri ->
            params.forEach { (key, value) -> uri.appendQueryParameter(key, value) }
        })

    private fun sign(uri: Uri.Builder): Uri = uri
        .appendQueryParameter("v", "1.16.1").appendQueryParameter("c", "QnapMusicAndroid")
        .appendQueryParameter("u", user).appendQueryParameter("t", token).appendQueryParameter("s", salt)
        .build()
}
