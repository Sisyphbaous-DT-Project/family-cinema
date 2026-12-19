package com.family.cinema

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.UUID

// 独立于主界面的桥，只接受本次任务的清单消息。页面不能借它读 Cookie 或调用原生操作。
internal class PlaylistCapture(private val view: WebView) {
    private val enabled = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
    private val source by lazy {
        view.context.assets.open("sniff-playlist.js").bufferedReader().use { it.readText() }
    }
    private var script: ScriptHandler? = null
    private var currentId = ""
    private var receive: ((String, String, String) -> Unit)? = null

    init {
        if (enabled) {
            WebViewCompat.addWebMessageListener(view, "fcPlaylist", setOf("*")) { _, msg, origin, _, _ ->
                if (receive != null && (origin.scheme == "https" || origin.scheme == "http") &&
                    msg.type == WebMessageCompat.TYPE_STRING) {
                    msg.data?.let { accept(it) }
                }
            }
        }
    }

    private fun accept(raw: String) {
        if (raw.length > 900 * 1024) return
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return
        if (obj.optString("id") != currentId) return
        val url = obj.optString("url")
        if (url.length > 8192) return
        val uri = Uri.parse(url)
        if (uri.scheme !in listOf("http", "https") || uri.host.isNullOrEmpty() || uri.userInfo != null) return
        val method = obj.optString("method")
        if (!method.matches(Regex("[A-Z]{1,16}"))) return
        val body = obj.optString("playlist")
        if (method == "GET") {
            if (body.isNotEmpty()) return
        } else if ((!body.startsWith("#EXTM3U\n") && !body.startsWith("#EXTM3U\r\n")) ||
            body.toByteArray().size > 512 * 1024) return
        receive?.invoke(url, method, body)
    }

    fun start(onPlaylist: (String, String, String) -> Unit): Boolean {
        stop()
        if (!enabled) return false
        currentId = UUID.randomUUID().toString()
        script = WebViewCompat.addDocumentStartJavaScript(
            view, source.replace("__CAPTURE_ID__", currentId), setOf("*")
        )
        receive = onPlaylist
        return true
    }

    fun stop() {
        receive = null
        script?.remove()
        script = null
    }
}
