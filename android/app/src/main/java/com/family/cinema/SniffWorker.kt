package com.family.cinema

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

// 解析助手：盒子静态解析不出视频地址时，会把"播放页"派给在线的手机。
// 这里用一个看不见的 WebView 打开播放页，拦截它发出的 m3u8/mp4 请求，把真实地址回报给盒子。
// 新版盒子还接收非 GET 的 M3U8 正文，旧盒子和旧 WebView 仍用原来的地址嗅探。
// 只要 App 开着、开关打开，就持续向盒子长轮询取任务；电脑浏览器上点播放也能借用这台手机。
class SniffWorker(ctx: Context, private val prefs: SharedPreferences) {
    private val app = ctx.applicationContext
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var running = false
    private var loopThread: Thread? = null
    private var webView: WebView? = null // 只在主线程访问
    private val relay = RelayServer()
    private var capture: PlaylistCapture? = null

    private val deviceId: String = prefs.getString("device_id", null) ?: UUID.randomUUID().toString().also {
        prefs.edit().putString("device_id", it).apply()
    }

    // score：3=路径以 .m3u8 结尾，2=路径以 .mp4/.flv 结尾，1=只是带 Range 头的媒体请求（地址里没有后缀）
    private class Hit(
        val url: String, val headers: Map<String, String>, val score: Int,
        val method: String = "", val playlist: String = ""
    )

    private class Active(val job: JSONObject) {
        val hits = java.util.Collections.synchronizedList(mutableListOf<Hit>())
        val latch = CountDownLatch(1)
        val requests = LinkedHashMap<String, Map<String, String>>() // 只暂存少量请求头，供无扩展名清单匹配
        var captured = 0
        @Volatile var capturing = false
        @Volatile var finished = false
        @Volatile var pickScheduled = false
        @Volatile var result: Hit? = null
        @Volatile var cookie: String? = null
    }

    @Volatile private var active: Active? = null
    @Volatile private var currentUA: String = DESKTOP_UA // WebView 的方法只能在主线程调，UA 另存一份给后台线程用

    val isRunning: Boolean get() = running

    fun start() {
        if (running) return
        running = true
        relay.startRelay()
        prefs.edit().putBoolean("sniff_enabled", true).apply()
        loopThread = Thread { loop() }.apply { isDaemon = true; name = "sniff-worker"; start() }
    }

    fun stop() {
        running = false
        relay.stopRelay()
        prefs.edit().putBoolean("sniff_enabled", false).apply()
        loopThread?.interrupt()
        main.post { destroyView() }
    }

    /** Activity 销毁时调用：停掉线程但不改用户的开关设置 */
    fun release() {
        running = false
        relay.stopRelay()
        loopThread?.interrupt()
        main.post { destroyView() }
    }

    private fun destroyView() {
        capture?.stop()
        capture = null
        webView?.destroy()
        webView = null
    }

    // ---------- 向盒子长轮询取任务 ----------
    private fun loop() {
        while (running) {
            val base = prefs.getString("server_addr", "") ?: ""
            if (base.isEmpty()) { sleepQuiet(3000); continue }
            try {
                val conn = URL("$base/api/anime/worker/poll?id=$deviceId").openConnection() as HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 35000 // 盒子最长 25 秒才会回复 204
                // 每次轮询都登记最新代取节点；令牌短期有效，盒子按真实对端 IP 记录地址。
                if (relay.port > 0) {
                    conn.setRequestProperty("X-Relay-Port", relay.port.toString())
                    conn.setRequestProperty("X-Relay-Token", relay.newTicket())
                }
                if (conn.responseCode == 200) {
                    val job = JSONObject(conn.inputStream.bufferedReader().readText())
                    report(base, runJob(job))
                } else {
                    conn.inputStream?.close()
                }
            } catch (e: InterruptedException) {
                return
            } catch (e: Exception) {
                Log.d("SniffWorker", "轮询失败: ${e.message}")
                sleepQuiet(3000)
            }
        }
    }

    private fun sleepQuiet(ms: Long) {
        try { Thread.sleep(ms) } catch (e: InterruptedException) { /* 被 stop 打断 */ }
    }

    private fun report(base: String, res: JSONObject) {
        try {
            val conn = URL("$base/api/anime/worker/result").openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = 5000
            conn.readTimeout = 8000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(res.toString().toByteArray()) }
            conn.responseCode
            conn.inputStream?.close()
        } catch (e: Exception) {
            Log.d("SniffWorker", "回报失败: ${e.message}")
        }
    }

    // ---------- 执行一个嗅探任务 ----------
    private fun runJob(job: JSONObject): JSONObject {
        val a = Active(job)
        val timeout = job.optLong("timeoutMs", 15000).coerceIn(5000, 30000)
        active = a
        main.post { startOnMain(a, timeout) }
        try {
            a.latch.await(timeout + 3000, TimeUnit.MILLISECONDS)
        } finally {
            a.finished = true
            if (active === a) active = null
            main.post {
                if (active == null) {
                    capture?.stop()
                    webView?.let { it.stopLoading(); it.loadUrl("about:blank") }
                }
            }
        }

        val res = JSONObject().put("jobId", job.optString("id"))
        val hit = a.result
        if (hit == null) {
            return res.put("ok", false).put("error", "手机没有嗅探到视频地址（可能需要验证码或页面结构特殊）")
        }
        // 其余命中的地址作为备选一并回报：主地址盒子读不到时（广告、盒子连不上的 CDN）盒子依次试它们
        val alts = JSONArray()
        synchronized(a.hits) { a.hits.toList() }
            .filter { it.url != hit.url }
            .sortedByDescending { it.score }
            .distinctBy { it.url }
            .take(3)
            .forEach { alts.put(candidateJson(it, cookieFor(it))) }
        val main = candidateJson(hit, a.cookie)
        if (relay.port > 0) {
            res.put("relayPort", relay.port).put("relayToken", relay.newTicket())
        }
        for (key in main.keys()) res.put(key, main.get(key))
        res.put("ok", true).put("alts", alts)
        // 盒子回报接口限制 1 MiB，按实际 JSON 字节计算，先舍弃低优先级备选。
        while (res.toString().toByteArray().size > 1024 * 1024) {
            if (alts.length() == 0) return JSONObject().put("jobId", job.optString("id"))
                .put("ok", false).put("error", "播放清单太大，请换一条线路")
            alts.remove(alts.length() - 1)
        }
        return res
    }

    // 只给原生网络层真正观察到的请求附带 Cookie，网页发来的消息不允许指定取 Cookie 的地址。
    private fun cookieFor(hit: Hit): String? =
        if (hit.method.isEmpty()) CookieManager.getInstance().getCookie(hit.url) else null

    private fun found(a: Active, hit: Hit) {
        if (active !== a || a.finished) return
        a.hits.add(hit)
        if (hit.score >= 3 || !a.pickScheduled) {
            a.pickScheduled = true
            main.postDelayed({ pick(a) }, if (hit.score >= 3) 1200 else 3500)
        }
    }

    private fun candidateJson(hit: Hit, cookie: String?): JSONObject {
        val headers = JSONObject()
        for ((key, value) in hit.headers) {
            when {
                key.equals("Referer", true) -> headers.put("Referer", value)
                key.equals("User-Agent", true) -> headers.put("User-Agent", value)
                key.lowercase() in FORWARD_HIT_HEADERS -> headers.put(key, value)
            }
        }
        if (!headers.has("User-Agent")) headers.put("User-Agent", currentUA)
        cookie?.let { headers.put("Cookie", it) }
        return JSONObject().put("url", hit.url)
            .put("kind", if (hit.score >= 3) "hls" else "mp4")
            .put("headers", headers)
            .apply {
                if (hit.playlist.isNotEmpty()) {
                    put("method", hit.method)
                    put("playlist", hit.playlist)
                }
            }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): WebView {
        val wv = WebView(app)
        // 仅静音后台解析用的 WebView，包括跨域播放器和 Web Audio；不动系统音量和前台播放页。
        val muted = runCatching {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) return@runCatching false
            WebViewCompat.setAudioMuted(wv, true)
            WebViewCompat.isAudioMuted(wv)
        }.getOrDefault(false)
        val earlyMute = !muted && runCatching {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return@runCatching false
            WebViewCompat.addDocumentStartJavaScript(wv, MUTE_JS, setOf("*"))
            true
        }.getOrDefault(false)
        // 不挂在界面上的 WebView 默认是 0×0，播放器按容器尺寸初始化会失败：给它一个桌面视口大小
        wv.measure(
            android.view.View.MeasureSpec.makeMeasureSpec(1280, android.view.View.MeasureSpec.EXACTLY),
            android.view.View.MeasureSpec.makeMeasureSpec(720, android.view.View.MeasureSpec.EXACTLY)
        )
        wv.layout(0, 0, 1280, 720)
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            blockNetworkImage = true            // 嗅探不需要图片，省流量加快加载
            loadsImagesAutomatically = false
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
        }
        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                if (!muted && !earlyMute) view.evaluateJavascript(MUTE_JS, null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!muted && !earlyMute) view.evaluateJavascript(MUTE_JS, null)
                view.evaluateJavascript(POKE_JS, null)
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val a = active
                if (a != null && !a.finished) {
                    val u = request.url.toString()
                    val hdrs = request.requestHeaders ?: emptyMap()
                    val score = if (request.isForMainFrame) 0 else mediaScore(u, hdrs)
                    if (a.capturing && !request.isForMainFrame) {
                        synchronized(a.requests) {
                            if (a.requests.size >= 64) a.requests.remove(a.requests.keys.first())
                            a.requests[u] = hdrs.filterKeys { it.lowercase() in FORWARD_HIT_HEADERS ||
                                it.equals("Referer", true) || it.equals("User-Agent", true) }
                        }
                    }
                    if (score > 0 && !isAd(u) && (request.method == "GET" || !a.capturing)) {
                        found(a, Hit(u, hdrs, score))
                    }
                }
                return null // 一律放行，让页面照常加载
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            // 页面里的 alert/confirm 会卡住脚本，直接放行
            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult): Boolean { result.confirm(); return true }
            override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult): Boolean { result.cancel(); return true }
        }
        return wv
    }

    private fun startOnMain(a: Active, timeout: Long) {
        if (a.finished || active !== a) return
        val wv = webView ?: createWebView().also { webView = it }
        if (a.job.optBoolean("acceptPlaylist")) {
            a.capturing = runCatching {
                val helper = capture ?: PlaylistCapture(wv).also { capture = it }
                helper.start { url, method, playlist ->
                    if (active !== a || a.finished || a.captured >= 4 || isAd(url)) return@start
                    a.captured++
                    val headers = synchronized(a.requests) { a.requests[url] }.orEmpty()
                    found(a, Hit(url, headers, if (playlist.isEmpty()) 3 else 4, method, playlist))
                }
            }.onFailure { Log.w("SniffWorker", "清单捕获不可用，继续使用地址嗅探") }.getOrDefault(false)
        }
        val ua = a.job.optString("ua")
        currentUA = if (ua.isNotEmpty()) ua else DESKTOP_UA
        wv.settings.userAgentString = currentUA
        val headers = HashMap<String, String>()
        val referer = a.job.optString("referer")
        if (referer.isNotEmpty()) headers["Referer"] = referer
        wv.loadUrl(a.job.optString("pageUrl"), headers)
        // 一些播放器要点一下才开始加载视频，隔一会儿就"戳"一次页面
        for (delay in longArrayOf(1500, 3500, 6500, 10000)) {
            main.postDelayed({ if (!a.finished) webView?.evaluateJavascript(POKE_JS, null) }, delay)
        }
        main.postDelayed({ pick(a) }, timeout) // 超时兜底：没有命中就以失败收场
    }

    // 从已有的命中里挑最合适的一个并结束任务
    private fun pick(a: Active) {
        if (a.finished) return
        val hits = synchronized(a.hits) { a.hits.toList() }
        val best = hits.maxByOrNull { it.score } // 同分取先到的
        a.finished = true
        a.result = best
        if (best != null) a.cookie = cookieFor(best)
        a.latch.countDown()
    }

    companion object {
        private val FORWARD_HIT_HEADERS = setOf(
            "origin", "accept", "accept-language", "x-requested-with",
            "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user",
            "dnt", "cache-control", "pragma"
        )
        private const val DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        // 路径（不含参数）以这些结尾的一定不是要找的视频：网页、脚本、图片、音频、HLS 分片
        private val NOT_VIDEO_PATH = Regex(
            "\\.(html?|php\\d?|aspx?|jsp|js|css|json|xml|txt|png|jpe?g|gif|webp|ico|svg|woff2?|ttf|" +
                "mp3|m4a|aac|wav|ogg|ts|m4s)$", RegexOption.IGNORE_CASE
        )
        private val AD_WORDS = listOf(
            "doubleclick", "googlesyndication", "/ads/", "/ad/", "adserver", "advert", "preroll", "/adv/",
            "adposter" // aafun 播放器的片头广告视频
        )

        // 判断一个请求像不像"视频"。只看路径里的后缀，不看参数里的——
        // 否则 player.html?url=xxx.m3u8 这种播放器网页会被误当成视频。
        // 后缀不在路径里的（云存储下载链接等）靠 Range 头判断：只有 <video> 取流才会带 Range。
        private fun mediaScore(url: String, headers: Map<String, String>): Int {
            val path = (android.net.Uri.parse(url).path ?: "").lowercase()
            if (NOT_VIDEO_PATH.containsMatchIn(path)) return 0
            if (path.endsWith(".m3u8")) return 3
            if (path.endsWith(".mp4") || path.endsWith(".flv")) return 2
            return if (headers.keys.any { it.equals("Range", true) }) 1 else 0
        }
        private fun isAd(url: String): Boolean {
            val l = url.lowercase()
            return AD_WORDS.any { l.contains(it) }
        }

        // 老内核兜底。站点可能在自动起播后再次恢复音量。
        private const val MUTE_JS =
            "(function(){try{var p=HTMLMediaElement.prototype.play;if(p.__fc)return;" +
                "function mute(v){if(v instanceof HTMLMediaElement){if(!v.muted)v.muted=true;if(v.volume)v.volume=0}}" +
                "['play','playing','volumechange'].forEach(function(t){document.addEventListener(t,function(e){mute(e.target)},true)});" +
                "HTMLMediaElement.prototype.play=function(){try{mute(this)}catch(e){}return p.apply(this,arguments)};" +
                "HTMLMediaElement.prototype.play.__fc=1}catch(e){}})();"

        // 尝试起播：对 <video> 调 play，并点击常见播放器的"开始播放"按钮（含同源 iframe 里的）
        private const val POKE_JS =
            "(function(){try{" +
                "var sels=['.vjs-big-play-button','.dplayer-play-icon','.xgplayer-start','.art-state','.plyr__control--overlaid'," +
                "'.jw-icon-display','[class*=\"play-btn\"]','[class*=\"playBtn\"]','[class*=\"start-btn\"]'];" +
                "function go(d){try{var v=d.querySelector('video');if(v){v.muted=true;var r=v.play();if(r&&r.catch)r.catch(function(){});}" +
                "sels.forEach(function(s){var e=d.querySelector(s);if(e&&e.click)e.click();});" +
                "[].forEach.call(d.querySelectorAll('iframe'),function(f){try{if(f.contentDocument)go(f.contentDocument)}catch(e){}});}catch(e){}}" +
                "go(document);}catch(e){}})();"
    }
}
