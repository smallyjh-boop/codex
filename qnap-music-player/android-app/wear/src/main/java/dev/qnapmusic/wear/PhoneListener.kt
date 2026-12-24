package dev.qnapmusic.wear

import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import dev.qnapmusic.app.Song
import java.util.concurrent.TimeUnit

/** Receives what the phone app sends, see WatchLink.kt there. */
class PhoneListener : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        for (event in events) if (event.type == DataEvent.TYPE_CHANGED) receive(application as WatchApp, event.dataItem)
    }

    companion object {
        /** Not on the main thread. Safe to call again with the same item. */
        fun receive(app: WatchApp, item: DataItem) {
            val path = item.uri.path.orEmpty()
            val data = DataMapItem.fromDataItem(item).dataMap
            if (path == "/music/account") {
                app.fromPhone(
                    data.getString("home", ""), data.getString("away", ""),
                    data.getString("user", ""), data.getString("token", ""), data.getString("salt", "")
                )
            } else if (path.startsWith("/music/save/")) {
                val client = Wearable.getDataClient(app)
                val asset = data.getAsset("songs") ?: return
                runCatching {
                    val songs = Tasks.await(client.getFdForAsset(asset)).inputStream.use { it.readBytes().decodeToString() }
                    app.saved.save(Song.parse(songs), app.rate)
                    client.deleteDataItems(item.uri)
                }
            }
        }

        /** What arrived before this app was installed or opened. */
        fun catchUp(app: WatchApp) {
            runCatching {
                val items = Tasks.await(Wearable.getDataClient(app).dataItems, 10, TimeUnit.SECONDS)
                val list = items.map { it.freeze() }
                items.release()
                list.sortedBy { it.uri.path }.forEach { runCatching { receive(app, it) } }
            }
        }
    }
}
