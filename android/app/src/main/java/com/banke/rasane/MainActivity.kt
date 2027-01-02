package com.banke.rasane

import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.util.Log
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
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
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import android.provider.MediaStore
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private val background = Executors.newSingleThreadExecutor()
    private var updatePromptShown = false
    @Volatile private var mainOriginLoaded = false
    private var blobSmokeTriggered = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = android.graphics.Color.rgb(7, 91, 59)
        window.navigationBarColor = android.graphics.Color.rgb(7, 31, 23)

        webView = WebView(this)
        webView.setBackgroundColor(android.graphics.Color.rgb(7, 31, 23))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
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

        webView.addJavascriptInterface(AndroidDownloadBridge(), "BankResanehDownload")

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                if (uri.scheme == "https" && uri.host == MAIN_HOST && (uri.port == -1 || uri.port == 443)) return false
                if (uri.scheme == "https" || uri.scheme == "http") return openExternal(uri)
                return true
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url?.startsWith(MAIN_ORIGIN) == true) {
                    mainOriginLoaded = true
                    installBlobDownloadBridge()
                    if (BuildConfig.DEBUG && intent.getBooleanExtra(EXTRA_BLOB_DOWNLOAD_SMOKE, false) && !blobSmokeTriggered) {
                        blobSmokeTriggered = true
                        webView.evaluateJavascript(BLOB_DOWNLOAD_SMOKE_JS, null)
                    }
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
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
                } else {
                    setDestinationInExternalFilesDir(this@MainActivity, Environment.DIRECTORY_DOWNLOADS, filename)
                }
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

    private fun installBlobDownloadBridge() {
        webView.evaluateJavascript(BLOB_DOWNLOAD_BRIDGE_JS, null)
    }

    private fun sanitizeDownloadName(value: String): String {
        val basename = value.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = basename.filter { it.isLetterOrDigit() || it in " ._-" }.take(120)
        return cleaned.ifBlank { "BankResaneh-export" }
    }

    private fun saveBlobToDownloads(fileName: String, mimeType: String, bytes: ByteArray) {
        val safeName = sanitizeDownloadName(fileName)
        val safeMimeType = mimeType.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                put(MediaStore.MediaColumns.MIME_TYPE, safeMimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("Could not create the Downloads entry")
            try {
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IOException("Could not open the Downloads output stream")
                val ready = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                contentResolver.update(uri, ready, null, null)
            } catch (error: Exception) {
                contentResolver.delete(uri, null, null)
                throw error
            }
            runOnUiThread {
                Toast.makeText(this, "فایل در پوشه دانلودها ذخیره شد", Toast.LENGTH_LONG).show()
            }
        } else {
            val directory = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: throw IOException("External app downloads directory is unavailable")
            val file = File(directory, safeName)
            file.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val openIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, safeMimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            runOnUiThread {
                Toast.makeText(this, "فایل ذخیره شد؛ در حال بازکردن آن", Toast.LENGTH_LONG).show()
                try {
                    startActivity(Intent.createChooser(openIntent, "بازکردن فایل"))
                } catch (_: Exception) {
                    Toast.makeText(this, "فایل در پوشه دانلودهای برنامه ذخیره شد", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private inner class AndroidDownloadBridge {
        @JavascriptInterface
        fun saveBase64(fileName: String?, mimeType: String?, encoded: String?) {
            if (!mainOriginLoaded) return
            val payload = encoded ?: return
            if (payload.isBlank() || payload.length > MAX_BLOB_BASE64_CHARS) {
                notifyTooLarge()
                return
            }
            background.execute {
                try {
                    val bytes = Base64.decode(payload, Base64.DEFAULT)
                    if (bytes.size > MAX_BLOB_BYTES) {
                        notifyTooLarge()
                        return@execute
                    }
                    saveBlobToDownloads(fileName.orEmpty(), mimeType.orEmpty(), bytes)
                } catch (error: Exception) {
                    Log.e(TAG, "Blob export save failed", error)
                    runOnUiThread {
                        Toast.makeText(this@MainActivity, "ذخیره فایل خروجی ناموفق بود", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }

        @JavascriptInterface
        fun notifyTooLarge() {
            runOnUiThread {
                Toast.makeText(this@MainActivity, "حجم فایل خروجی برای ذخیره در برنامه زیاد است", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun checkForUpdates(silent: Boolean) {
        if (updatePromptShown || isFinishing || isDestroyed) return
        val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val lastCheck = preferences.getLong(KEY_LAST_UPDATE_CHECK, 0L)
        if (silent && now - lastCheck < UPDATE_CHECK_INTERVAL_MS) return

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
                preferences.edit().putLong(KEY_LAST_UPDATE_CHECK, now).apply()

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

                runOnUiThread {
                    if (isFinishing || isDestroyed || updatePromptShown) return@runOnUiThread
                    updatePromptShown = true
                    AlertDialog.Builder(this)
                        .setTitle("نسخهٔ جدید بانک رسانه")
                        .setMessage("نسخهٔ $tag آماده است. برای دریافت فایل نصب و به‌روزرسانی امن، صفحهٔ انتشار رسمی باز شود؟")
                        .setPositiveButton("دریافت به‌روزرسانی") { _, _ ->
                            openExternal(Uri.parse(releaseUrl))
                        }
                        .setNegativeButton("بعداً", null)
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
        private const val UPDATE_CHECK_INTERVAL_MS = 24L * 60L * 60L * 1000L
        private const val FILE_CHOOSER_REQUEST = 7012
        private const val EXTRA_BLOB_DOWNLOAD_SMOKE = "androidBlobDownloadSmoke"
        private const val MAX_BLOB_BYTES = 30 * 1024 * 1024
        private const val MAX_BLOB_BASE64_CHARS = 42_000_000
        private const val BLOB_DOWNLOAD_BRIDGE_JS = """
            (() => {
              if (window.__bankResanehBlobBridgeInstalled) return;
              const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
              const blobs = new Map();
              URL.createObjectURL = function(blob) {
                const objectUrl = nativeCreateObjectURL(blob);
                if (blob instanceof Blob) blobs.set(objectUrl, blob);
                return objectUrl;
              };
              document.addEventListener('click', (event) => {
                const target = event.target;
                const anchor = target instanceof Element ? target.closest('a[download]') : null;
                if (!anchor || !anchor.href || !anchor.href.startsWith('blob:')) return;
                const blob = blobs.get(anchor.href);
                if (!blob) return;
                event.preventDefault();
                event.stopPropagation();
                const fileName = anchor.download || 'BankResaneh-export';
                if (blob.size > 30 * 1024 * 1024) {
                  window.BankResanehDownload?.notifyTooLarge?.();
                  return;
                }
                const reader = new FileReader();
                reader.onloadend = () => {
                  const dataUrl = typeof reader.result === 'string' ? reader.result : '';
                  const separator = dataUrl.indexOf(',');
                  if (separator >= 0) {
                    window.BankResanehDownload?.saveBase64?.(
                      fileName,
                      blob.type || 'application/octet-stream',
                      dataUrl.substring(separator + 1)
                    );
                  }
                  blobs.delete(anchor.href);
                };
                reader.readAsDataURL(blob);
              }, true);
              window.__bankResanehBlobBridgeInstalled = true;
            })();
        """
        private const val BLOB_DOWNLOAD_SMOKE_JS = """
            (() => {
              const blob = new Blob(['BankResaneh blob smoke'], { type: 'text/plain' });
              const url = URL.createObjectURL(blob);
              const anchor = document.createElement('a');
              anchor.href = url;
              anchor.download = 'bankresaneh-blob-smoke.txt';
              document.body.appendChild(anchor);
              anchor.click();
              anchor.remove();
              setTimeout(() => URL.revokeObjectURL(url), 2000);
            })();
        """
    }
}
