package dev.qnapmusic.app

import com.google.android.gms.wearable.Asset
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable

/**
 * Tells the watch app where the NAS is, how to sign in, and which songs to
 * save. Data items reach the watch later if it is out of range now. Works
 * only when both apps have the same package name and signature.
 */
class WatchLink(private val app: MusicApp) {
    fun sendAccount() {
        if (!app.account.signedIn) return
        val request = PutDataMapRequest.create("/music/account").apply {
            dataMap.putString("home", app.network.address(Network.Place.HOME))
            dataMap.putString("away", app.network.address(Network.Place.AWAY))
            dataMap.putString("user", app.account.user)
            dataMap.putString("token", app.account.token)
            dataMap.putString("salt", app.account.salt)
        }
        // Fails on phones without Google services; those have no watch to talk to.
        runCatching { Wearable.getDataClient(app).putDataItem(request.asPutDataRequest().setUrgent()) }
    }

    /** [done] gets "sent", "missing" (no watch with the app) or "failed". */
    fun sendSongs(songs: String, done: (String) -> Unit) {
        runCatching {
            Wearable.getCapabilityClient(app).getCapability("qnap_music_watch", CapabilityClient.FILTER_ALL)
                .addOnFailureListener { done("missing") }
                .addOnSuccessListener { watch ->
                    if (watch.nodes.isEmpty()) return@addOnSuccessListener done("missing")
                    sendAccount()
                    val request = PutDataMapRequest.create("/music/save/${System.currentTimeMillis()}").apply {
                        dataMap.putAsset("songs", Asset.createFromBytes(songs.toByteArray()))
                    }
                    Wearable.getDataClient(app).putDataItem(request.asPutDataRequest().setUrgent())
                        .addOnSuccessListener { done("sent") }
                        .addOnFailureListener { done("failed") }
                }
        }.onFailure { done("missing") }
    }
}
