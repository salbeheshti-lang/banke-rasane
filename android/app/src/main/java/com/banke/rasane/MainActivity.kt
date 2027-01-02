package com.banke.rasane

import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.util.Log
import android.view.View
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.SslErrorHandler
import android.net.http.SslError
import android.widget.Toast
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private val background = Executors.newSingleThreadExecutor()
    private var updatePromptShown = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(7, 91, 59)
        window.navigationBarColor = android.graphics.Color.rgb(7, 31, 23)
        window.decorView.systemUiVisibility = 0

        webView = WebView(this)
        webView.setBackgroundColor(android.graphics.Color.rgb(7, 31, 23))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadsImagesAutomatically = true
            mediaPlaybackRequiresUserGesture = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString BankResanehAndroid/${BuildConfig.VERSION_NAME}"
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                if (uri.scheme == "https" && uri.host == MAIN_HOST) return false
                if (uri.scheme == "https" || uri.scheme == "http") {
                    return openExternal(uri)
                }
                return true
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url?.startsWith(MAIN_ORIGIN) == true) {
                    Log.i(TAG, "BankResaneh Main Worker page ready")
                    checkForUpdates(silent = true)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.uploadCallback?.onReceiveValue(null)
                this@MainActivity.uploadCallback = filePathCallback
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST)
                    true
                } catch (error: Exception) {
                    this@MainActivity.uploadCallback = null
                    Toast.makeText(this@MainActivity, "انتخاب فایل در این دستگاه در دسترس نیست", Toast.LENGTH_LONG).show()
                    false
                }
            }
        }

        webView.setDownloadListener(DownloadListener { url, _, contentDisposition, mimeType, _ ->
            startDownload(url, contentDisposition, mimeType)
        })

        setContentView(webView)
        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(MAIN_ORIGIN)
        }
    }

    private fun openExternal(uri: Uri): Boolean {
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (_: Exception) {
            Toast.makeText(this, "بازکردن پیوند ممکن نیست", Toast.LENGTH_SHORT).show()
            true
        }
    }

    private fun startDownload(url: String?, contentDisposition: String?, mimeType: String?) {
        if (url.isNullOrBlank() || !url.startsWith("https://")) {
            Toast.makeText(this, "دانلود ناامن مسدود شد", Toast.LENGTH_LONG).show()
            return
        }
        try {
            val safeUrl = url
            val filename = URLUtil.guessFileName(safeUrl, contentDisposition, mimeType)
            val request = DownloadManager.Request(Uri.parse(safeUrl)).apply {
                setTitle(filename)
                setDescription("دانلود از بانک رسانه")
                setMimeType(mimeType ?: "application/octet-stream")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalFilesDir(this@MainActivity, Environment.DIRECTORY_DOWNLOADS, filename)
                setAllowedOverMetered(true)
                setAllowedOverRoaming(false)
                CookieManager.getInstance().getCookie(safeUrl)?.takeIf { it.isNotBlank() }?.let {
                    addRequestHeader("Cookie", it)
                }
            }
            (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            Toast.makeText(this, "دانلود آغاز شد", Toast.LENGTH_SHORT).show()
        } catch (error: Exception) {
            Log.e(TAG, "Download could not start", error)
            Toast.makeText(this, "شروع دانلود ناموفق بود", Toast.LENGTH_LONG).show()
        }
    }

    private fun checkForUpdates(silent: Boolean) {
        if (updatePromptShown || isFinishing || isDestroyed) return
        val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val lastCheck = preferences.getLong(KEY_LAST_UPDATE_CHECK, 0L)
        if (silent && now - lastCheck < UPDATE_CHECK_INTERVAL_MS) return
        preferences.edit().putLong(KEY_LAST_UPDATE_CHECK, now).apply()

        background.execute {
            try {
                val connection = (URL(RELEASES_API).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 7000
                    readTimeout = 7000
                    requestMethod = "GET"
                    setRequestProperty("Accept", "application/vnd.github+json")
                    setRequestProperty("User-Agent", "BankResaneh-Android")
                }
                val release = try {
                    if (connection.responseCode !in 200..299) return@execute
                    JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
                } finally {
                    connection.disconnect()
                }

                val tag = release.optString("tag_name")
                val releaseUrl = release.optString("html_url")
                val assets = release.optJSONArray("assets") ?: return@execute
                var hasApk = false
                for (index in 0 until assets.length()) {
                    if (assets.optJSONObject(index)?.optString("name") == APK_ASSET_NAME) {
                        hasApk = true
                        break
                    }
                }
                if (!hasApk || versionCodeFromTag(tag) <= versionCodeFromTag(BuildConfig.VERSION_NAME)) return@execute
                if (preferences.getString(KEY_LAST_PROMPTED_TAG, "") == tag) return@execute

                runOnUiThread {
                    if (isFinishing || isDestroyed || updatePromptShown) return@runOnUiThread
                    updatePromptShown = true
                    AlertDialog.Builder(this)
                        .setTitle("نسخهٔ جدید بانک رسانه")
                        .setMessage("نسخهٔ $tag آماده است. برای دریافت فایل نصب و به‌روزرسانی امن، صفحهٔ انتشار رسمی باز شود؟")
                        .setPositiveButton("دریافت به‌روزرسانی") { _, _ ->
                            preferences.edit().putString(KEY_LAST_PROMPTED_TAG, tag).apply()
                            openExternal(Uri.parse(releaseUrl))
                        }
                        .setNegativeButton("بعداً") { _, _ ->
                            preferences.edit().putString(KEY_LAST_PROMPTED_TAG, tag).apply()
                        }
                        .setOnCancelListener {
                            preferences.edit().putString(KEY_LAST_PROMPTED_TAG, tag).apply()
                        }
                        .show()
                }
            } catch (error: Exception) {
                Log.w(TAG, "Update check unavailable: ${error.message}")
            }
        }
    }

    private fun versionCodeFromTag(value: String): Int {
        val parts = Regex("\\d+").findAll(value).mapNotNull { it.value.toIntOrNull() }.toList()
        if (parts.size < 3) return 0
        return parts[0] * 10000 + parts[1] * 100 + parts[2]
    }

    @Deprecated("Deprecated in Android API; retained for the system document picker callback")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_CHOOSER_REQUEST) return
        val result = if (resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            when {
                clip != null -> Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
                data.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        uploadCallback?.onReceiveValue(result)
        uploadCallback = null
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    @Deprecated("Deprecated in Android API; use the system back dispatcher on newer Android versions")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
        background.shutdownNow()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "BankResaneh"
        private const val MAIN_HOST = "bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev"
        private const val MAIN_ORIGIN = "https://$MAIN_HOST/"
        private const val RELEASES_API = "https://api.github.com/repos/salbeheshti-lang/banke-rasane/releases/latest"
        private const val APK_ASSET_NAME = "BankResaneh-Android.apk"
        private const val PREFERENCES = "bankresaneh-android"
        private const val KEY_LAST_UPDATE_CHECK = "last-update-check"
        private const val KEY_LAST_PROMPTED_TAG = "last-prompted-tag"
        private const val UPDATE_CHECK_INTERVAL_MS = 24L * 60L * 60L * 1000L
        private const val FILE_CHOOSER_REQUEST = 7012
    }
}
