package com.family.cinema

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.view.Window
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray

// 独立窗口只在用户点击后打开。验证由本人在站点页面上完成，不向站点注入 App 的原生桥。
internal class LmmVerification(
    activity: Activity,
    private val keyword: String,
    private val done: (String?) -> Unit
) : Dialog(activity) {
    private var result: String? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        setCanceledOnTouchOutside(false)
        val pad = (12 * context.resources.displayMetrics.density).toInt()
        val page = WebView(context)
        val tip = TextView(context).apply {
            text = "LMM · $keyword\n请在官网完成验证，搜索结果会自动带回。"
            setPadding(pad, pad, pad, pad)
        }
        fun collect(manual: Boolean) {
            if (!isShowing || !trusted(page.url)) return
            page.evaluateJavascript(READ_RESULTS) { value ->
                if (!isShowing || !trusted(page.url)) return@evaluateJavascript
                val items = runCatching { JSONArray(value) }.getOrNull()
                if (items != null && items.length() > 0) {
                    result = items.toString()
                    dismiss()
                } else if (manual) {
                    tip.text = "还没有读到结果。请完成验证，或在站内换个关键词。"
                }
            }
        }
        val actions = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(Button(context).apply {
                text = "返回"
                setOnClickListener { dismiss() }
            })
            addView(Button(context).apply {
                text = "带回结果"
                setOnClickListener { collect(true) }
            })
        }
        setContentView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            addView(tip)
            addView(page, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            addView(actions)
        })
        window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setOnDismissListener {
            page.stopLoading()
            (page.parent as? ViewGroup)?.removeView(page)
            page.destroy()
            done(result)
        }
        page.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = true
        }
        page.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                request.isForMainFrame && !trusted(request.url.toString())

            override fun onPageFinished(view: WebView, url: String?) {
                if (trusted(url)) collect(false)
            }
        }
        page.loadUrl(Uri.parse("https://www.lmm21.com/vod/search.html")
            .buildUpon().appendQueryParameter("wd", keyword).build().toString())
    }

    private fun trusted(url: String?): Boolean {
        val uri = Uri.parse(url ?: return false)
        return uri.scheme == "https" && uri.encodedAuthority == "www.lmm21.com"
    }

    companion object {
        // 只读搜索列表中公开的标题和详情路径，不读取整页、表单或会话信息。
        private const val READ_RESULTS = """
            (function(){
                if(location.origin!=='https://www.lmm21.com') return [];
                var items=[], seen=new Set();
                for(var a of document.querySelectorAll('#mdym > div h6.title a[href]')){
                    if(a.origin!==location.origin || !/^\/detail\/[0-9]+\.html$/.test(a.pathname))continue;
                    var name=(a.textContent||a.title||'').trim().slice(0,120);
                    if(!name || seen.has(a.pathname))continue;
                    seen.add(a.pathname);
                    items.push({name:name,src:location.origin+a.pathname});
                    if(items.length>=50)break;
                }
                return items;
            })()
        """
    }
}
