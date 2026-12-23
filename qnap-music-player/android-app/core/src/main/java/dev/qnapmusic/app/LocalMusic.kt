package dev.qnapmusic.app

import android.Manifest
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.MediaStore
import android.provider.OpenableColumns
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import org.json.JSONArray
import org.json.JSONObject

/**
 * Music that is on the phone anyway: everything Android knows of, chosen
 * folders, and single files that are copied into the app. Lists the files for
 * web/local.js, which reads the tags. Never changes them.
 */
class LocalMusic(private val context: Context) {
    private val prefs = context.getSharedPreferences("local", Context.MODE_PRIVATE)
    private val resolver: ContentResolver get() = context.contentResolver
    private val own = File(context.filesDir, "local")

    private var phone: Boolean
        get() = prefs.getBoolean("phone", false)
        set(value) = prefs.edit().putBoolean("phone", value).apply()
    private var folders: List<String>
        get() = JSONArray(prefs.getString("folders", "[]")).let { all -> List(all.length()) { all.getString(it) } }
        set(value) = prefs.edit().putString("folders", JSONArray(value).toString()).apply()

    val permission =
        if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE
    val permitted get() = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    // --- where to look

    fun roots(): JSONArray {
        val all = JSONArray()
        if (phone) all.put(root(PHONE, "手机里的音乐"))
        for (tree in folders) all.put(root(tree, "文件夹 ${nameOf(Uri.parse(tree))}"))
        val copies = own.listFiles().orEmpty().size
        if (copies > 0) all.put(root(OWN, "单独添加的歌曲 $copies 个文件"))
        return all
    }

    private fun root(id: String, name: String) = JSONObject().put("id", id).put("name", name)

    private fun nameOf(tree: Uri) = DocumentsContract.getTreeDocumentId(tree).substringAfter(':').ifEmpty { "整个存储" }

    fun addPhone() {
        phone = true
    }

    fun addFolder(tree: Uri) {
        resolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        folders = (folders + tree.toString()).distinct()
    }

    /** Access to single files ends sooner or later, so they are copied. */
    fun addFiles(files: List<Uri>) {
        own.mkdirs()
        for (uri in files) {
            val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: continue
            val target = File(own, name.replace(Regex("[/\\\\\\x00]"), "_"))
            val part = File(own, "${target.name}.part")
            try {
                resolver.openInputStream(uri)?.use { input -> part.outputStream().use(input::copyTo) }
                part.renameTo(target)
            } catch (_: IOException) {
                // not readable, or no space left
            } finally {
                part.delete()
            }
        }
    }

    fun drop(id: String) {
        when (id) {
            PHONE -> phone = false
            OWN -> own.deleteRecursively() // only the copies
            else -> {
                folders = folders - id
                runCatching { resolver.releasePersistableUriPermission(Uri.parse(id), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            }
        }
    }

    // --- the files

    /** [{ id, path, size, time, root }]. Takes a while; not for the main thread. */
    fun list(): JSONArray {
        val all = JSONArray()
        fun add(uri: Uri, path: String, size: Long, time: Long, root: String) {
            all.put(JSONObject().put("id", uri.toString()).put("path", path).put("size", size).put("time", time).put("root", root))
        }
        if (phone && permitted) runCatching { listPhone(::add) }
        for (tree in folders) {
            val uri = Uri.parse(tree)
            val name = nameOf(uri).substringAfterLast('/')
            runCatching { listFolder(uri, DocumentsContract.getTreeDocumentId(uri), name, tree, ::add) }
        }
        for (file in own.listFiles().orEmpty()) add(Uri.fromFile(file), file.name, file.length(), file.lastModified(), OWN)
        return all
    }

    @Suppress("DEPRECATION") // the path is still the only way to know the folder on Android 8 and 9
    private fun listPhone(add: (Uri, String, Long, Long, String) -> Unit) {
        val store = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        val columns = arrayOf(
            MediaStore.Audio.Media._ID, MediaStore.Audio.Media.DATA, MediaStore.Audio.Media.SIZE, MediaStore.Audio.Media.DATE_MODIFIED
        )
        resolver.query(store, columns, "${MediaStore.Audio.Media.IS_MUSIC} != 0", null, null)?.use { rows ->
            while (rows.moveToNext()) {
                val path = rows.getString(1).orEmpty().replace(Regex("^/storage/(emulated/\\d+|[^/]+)/"), "")
                add(ContentUris.withAppendedId(store, rows.getLong(0)), path, rows.getLong(2), rows.getLong(3), PHONE)
            }
        }
    }

    private fun listFolder(tree: Uri, id: String, path: String, root: String, add: (Uri, String, Long, Long, String) -> Unit) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
        val columns = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE,
            Document.COLUMN_LAST_MODIFIED
        )
        val inner = mutableListOf<Pair<String, String>>()
        resolver.query(children, columns, null, null, null)?.use { rows ->
            while (rows.moveToNext()) {
                val name = rows.getString(1).orEmpty()
                val place = "$path/$name"
                if (rows.getString(2) == Document.MIME_TYPE_DIR) {
                    if (!name.startsWith(".")) inner += rows.getString(0) to place
                } else if (LISTED.containsMatchIn(name)) {
                    add(DocumentsContract.buildDocumentUriUsingTree(tree, rows.getString(0)), place, rows.getLong(3), rows.getLong(4), root)
                }
            }
        }
        for ((child, place) in inner) listFolder(tree, child, place, root, add)
    }

    /** Part of a file, or null when it is none of those listed here. */
    fun open(id: String, from: Long, length: Long): InputStream? {
        val uri = Uri.parse(id)
        if (!allowed(uri)) return null
        val file = resolver.openFileDescriptor(uri, "r") ?: return null
        val stream = android.os.ParcelFileDescriptor.AutoCloseInputStream(file)
        try {
            (stream as FileInputStream).channel.position(from)
        } catch (_: IOException) { // not every folder of a cloud service can jump
            var left = from
            while (left > 0) left -= stream.skip(left).also { if (it <= 0) return null.also { stream.close() } }
        }
        return Part(stream, length)
    }

    private fun allowed(uri: Uri): Boolean = when (uri.scheme) {
        "file" -> File(uri.path.orEmpty()).canonicalFile.parentFile == own.canonicalFile
        "content" -> (uri.authority == MediaStore.AUTHORITY && phone) || folders.any { tree ->
            val top = Uri.parse(tree)
            DocumentsContract.isDocumentUri(context, uri) && uri.authority == top.authority &&
                runCatching { DocumentsContract.getTreeDocumentId(uri) == DocumentsContract.getTreeDocumentId(top) }.getOrDefault(false)
        }
        else -> false
    }

    private class Part(private val whole: InputStream, private var left: Long) : InputStream() {
        override fun read(): Int = if (left <= 0) -1 else whole.read().also { if (it >= 0) left -= 1 }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (left <= 0) return -1
            return whole.read(buffer, offset, minOf(length.toLong(), left).toInt()).also { if (it > 0) left -= it }
        }

        override fun close() = whole.close()
    }

    companion object {
        private const val PHONE = "phone"
        private const val OWN = "own"
        private const val MARK = "local:"
        private val LISTED = Regex(
            "\\.(mp3|flac|m4a|m4b|mp4|aac|ogg|oga|opus|wav|lrc|ape|wma|dsf|dff|wv|tta|tak|mpc|aiff?)$|^(cover|folder|front|album)\\.(jpe?g|png)$",
            RegexOption.IGNORE_CASE
        )

        fun isLocal(id: String) = id.startsWith(MARK)

        /** Where the song with this id is, or null for songs of the NAS. */
        fun uri(id: String): Uri? = if (isLocal(id)) Uri.parse(id.removePrefix(MARK)) else null
    }
}
