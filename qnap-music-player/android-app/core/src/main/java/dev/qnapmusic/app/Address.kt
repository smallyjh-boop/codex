package dev.qnapmusic.app

import java.net.URI

/** Accepts what people type: "192.168.1.10", "100.81.34.58", "nas.tail1234.ts.net", or a full URL. */
object Address {
    private const val DEFAULT_PORT = 18090

    /** The normalised base URL without a trailing slash, or null if it is not an address. */
    fun normalize(input: String): String? {
        val text = input.trim().trimEnd('/')
        if (text.isEmpty() || text.endsWith(":")) return null
        val typedScheme = text.contains("://")
        // "tailscale serve" publishes ts.net names over https on the normal port.
        val serve = !typedScheme && Regex("""[\w.-]+\.ts\.net""", RegexOption.IGNORE_CASE).matches(text)
        val uri = runCatching {
            URI(if (typedScheme) text else if (serve) "https://$text" else "http://$text")
        }.getOrNull() ?: return null
        if (uri.scheme != "http" && uri.scheme != "https") return null
        val host = uri.host ?: return null
        val port = when {
            uri.port != -1 -> ":${uri.port}"
            typedScheme || serve -> ""
            else -> ":$DEFAULT_PORT"
        }
        return "${uri.scheme}://$host$port${uri.path.orEmpty()}"
    }

    /** Every address next to [ip] in a home network, with the usual port; empty for any other kind of address. */
    fun neighbours(ip: String, port: Int = DEFAULT_PORT): List<String> {
        val parts = ip.split('.').mapNotNull { it.toIntOrNull() }
        if (parts.size != 4) return emptyList()
        val home = parts[0] == 192 && parts[1] == 168 || parts[0] == 10 || parts[0] == 172 && parts[1] in 16..31
        if (!home) return emptyList()
        val net = parts.take(3).joinToString(".")
        return (1..254).filter { it != parts[3] }.map { "http://$net.$it:$port" }
    }

    /** Addresses Tailscale hands out: 100.64.0.0/10. */
    fun isTailscaleIp(ip: String): Boolean {
        val parts = ip.split('.').mapNotNull { it.toIntOrNull() }
        return parts.size == 4 && parts[0] == 100 && parts[1] in 64..127
    }
}
