package dev.qnapmusic.app

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener

/**
 * Opens "nas://…" addresses on whichever route works at that moment, so a song
 * keeps loading when the phone leaves the home Wi-Fi.
 */
@OptIn(UnstableApi::class)
class NasDataSource(private val network: Network, private val http: DataSource) : DataSource by http {
    class Factory(private val network: Network) : DataSource.Factory {
        private val http = DefaultHttpDataSource.Factory().setConnectTimeoutMs(6000).setReadTimeoutMs(20_000)
        override fun createDataSource() = NasDataSource(network, http.createDataSource())
    }

    override fun addTransferListener(listener: TransferListener) = http.addTransferListener(listener)

    override fun getResponseHeaders(): Map<String, List<String>> = http.responseHeaders

    override fun open(spec: DataSpec): Long {
        val base = network.base()
        val target = Uri.parse("$base/rest${spec.uri.encodedPath}?${spec.uri.encodedQuery}")
        try {
            return http.open(spec.withUri(target))
        } catch (error: HttpDataSource.InvalidResponseCodeException) {
            throw error // reached the NAS: the route is fine
        } catch (error: HttpDataSource.HttpDataSourceException) {
            network.failed(base)
            throw error
        }
    }
}
