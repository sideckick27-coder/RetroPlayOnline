package com.retroplay.online

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.segmentation.subject.SubjectSegmentation
import com.google.mlkit.vision.segmentation.subject.SubjectSegmenterOptions

import android.app.Activity
import android.app.DownloadManager
import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Toast
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import android.webkit.URLUtil
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import java.security.MessageDigest
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

class MainActivity : Activity() {
    private lateinit var web: WebView
    private val mainHandler = Handler(Looper.getMainLooper())
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooserRequestCode = 1001
    private var pageLoadGeneration = 0
    private var pageReady = false
    private var loadingFallback = false

    private val baseUrl = "file:///android_asset/amigoverso.html"
    private val manifestUrl = "https://retroplay-online-server.onrender.com/api/updates/manifest"
    private val manifestSignatureUrl = "https://retroplay-online-server.onrender.com/api/updates/manifest.sig"
    private val updateBaseUrl = "https://retroplay-online-server.onrender.com/api/updates/"

    private val currentFile get() = File(filesDir, "amigoverso.html")
    private val pendingFile get() = File(filesDir, "amigoverso.pending")
    private val backupFile get() = File(filesDir, "amigoverso.backup")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = true
        web.settings.allowFileAccessFromFileURLs = false
        web.settings.allowUniversalAccessFromFileURLs = false
        web.settings.javaScriptCanOpenWindowsAutomatically = false
        web.addJavascriptInterface(PageBridge(), "AmigoversoNative")
        web.webViewClient = object : WebViewClient() {
            private fun handleNavigation(url: String?): Boolean {
                if (url.isNullOrBlank()) return true
                val uri = Uri.parse(url)

                if (uri.scheme == "file" &&
                    uri.path?.startsWith("/android_asset/") == true) {
                    return false
                }

                if (uri.scheme == "https") {
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: Exception) {
                        true
                    }
                }

                return true
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest
            ): Boolean = handleNavigation(request.url.toString())

            @Deprecated("Deprecated in Android")
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                url: String?
            ): Boolean = handleNavigation(url)
        }
        web.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            try {
                val downloadUri = Uri.parse(url)
                if (downloadUri.scheme != "https" ||
                    downloadUri.host != "retroplay-online-server.onrender.com") {
                    Toast.makeText(this, "Enlace de descarga no permitido.", Toast.LENGTH_LONG).show()
                    return@setDownloadListener
                }

                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val request = DownloadManager.Request(downloadUri).apply {
                    setTitle(fileName)
                    setDescription("Descargando archivo de Amigoverso")
                    setMimeType(mimeType)
                    addRequestHeader("User-Agent", userAgent)
                    setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                    )
                    setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS,
                        fileName
                    )
                }

                val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                manager.enqueue(request)
                Toast.makeText(this, "Descarga iniciada: $fileName", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "No se pudo iniciar la descarga.", Toast.LENGTH_LONG).show()
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback

                val requestedTypes = params?.acceptTypes
                    ?.flatMap { it.split(",") }
                    ?.mapNotNull { raw ->
                        when (raw.trim().lowercase()) {
                            ".zip", "zip", "application/zip" -> "application/zip"
                            ".apk", "application/vnd.android.package-archive" -> "application/vnd.android.package-archive"
                            "application/x-zip-compressed" -> "application/x-zip-compressed"
                            ".mp4", "video/mp4" -> "video/mp4"
                            ".webm", "video/webm" -> "video/webm"
                            ".pdf", "application/pdf" -> "application/pdf"
                            ".txt", "text/plain" -> "text/plain"
                            "audio/*", "audio/mp4", "audio/x-m4a", "audio/aac",
                            "audio/mpeg", "audio/ogg", "audio/wav", "audio/x-wav",
                            ".m4a", ".mp3", ".aac", ".ogg", ".wav" -> "audio/*"
                            "image/jpeg", "image/png", "image/webp", "image/*" -> raw.trim().lowercase()
                            else -> null
                        }
                    }
                    ?.distinct()
                    .orEmpty()

                val mimeTypes = requestedTypes.ifEmpty {
                    listOf("image/*")
                }

                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (mimeTypes.size == 1) mimeTypes.first() else "*/*"
                    if (mimeTypes.size > 1) {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toTypedArray())
                    }
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }

                return try {
                    startActivityForResult(
                        Intent.createChooser(intent, "Elegir archivo"),
                        fileChooserRequestCode
                    )
                    true
                } catch (_: Exception) {
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = null
                    false
                }
            }
        }
        setContentView(web)

        synchronizeApkVersion()
        activatePendingUpdate()
        loadSavedPage()
        checkForUpdates()
    }

    private inner class PageBridge {
        @JavascriptInterface
        fun ready() {
            runOnUiThread {
                pageReady = true
                if (loadingFallback) {
                    loadingFallback = false
                } else {
                    val prefs = getSharedPreferences("amigoverso_updates", MODE_PRIVATE)
                    val expectedHash = prefs.getString("pendingSha256", null)
                    val pendingCode = prefs.getInt("pendingVersionCode", 0)

                    if (currentFile.exists() && !expectedHash.isNullOrBlank() && pendingCode > 0) {
                        val actualHash = MessageDigest.getInstance("SHA-256")
                            .digest(currentFile.readBytes())
                            .joinToString("") { "%02x".format(it) }

                        if (actualHash == expectedHash) {
                            prefs.edit()
                                .putInt("versionCode", pendingCode)
                                .remove("pendingVersionCode")
                                .remove("pendingSha256")
                                .apply()
                            backupFile.delete()
                        }
                    }
                }
            }
        }

        @JavascriptInterface
        fun getSavedToken(): String {
            return getSharedPreferences("amigoverso_session", MODE_PRIVATE)
                .getString("token", "") ?: ""
        }

        @JavascriptInterface
        fun saveToken(token: String) {
            if (token.isNotBlank()) {
                getSharedPreferences("amigoverso_session", MODE_PRIVATE)
                    .edit().putString("token", token).apply()
            }
        }

        @JavascriptInterface
        fun clearToken() {
            getSharedPreferences("amigoverso_session", MODE_PRIVATE)
                .edit().remove("token").apply()
        }


        @JavascriptInterface
        fun removeBackground(imageData: String) {
            fun reportError(message: String) {
                runOnUiThread {
                    web.evaluateJavascript(
                        "window.onBackgroundRemovalError(${JSONObject.quote(message)})",
                        null
                    )
                }
            }

            try {
                if (imageData.length > 6 * 1024 * 1024) {
                    reportError("La imagen es demasiado grande para procesarla.")
                    return
                }

                val encoded = imageData.substringAfter("base64,", "")
                if (encoded.isBlank()) {
                    reportError("No se recibió una imagen válida.")
                    return
                }

                val bytes = Base64.decode(encoded, Base64.DEFAULT)
                val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                if (bitmap == null) {
                    reportError("No se pudo abrir la imagen.")
                    return
                }

                val options = SubjectSegmenterOptions.Builder()
                    .enableForegroundBitmap()
                    .build()
                val segmenter = SubjectSegmentation.getClient(options)

                segmenter.process(InputImage.fromBitmap(bitmap, 0))
                    .addOnSuccessListener { result ->
                        try {
                            val foreground = result.foregroundBitmap
                            if (foreground == null) {
                                reportError("No se pudo separar el sujeto. Comprobá que el modelo esté descargado y volvé a intentar.")
                            } else {
                                val output = ByteArrayOutputStream()
                                foreground.compress(Bitmap.CompressFormat.PNG, 100, output)
                                val dataUrl = "data:image/png;base64," +
                                    Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)

                                runOnUiThread {
                                    web.evaluateJavascript(
                                        "window.onBackgroundRemoved(${JSONObject.quote(dataUrl)})",
                                        null
                                    )
                                }
                            }
                        } catch (e: Exception) {
                            reportError("Error al preparar la imagen transparente.")
                        } finally {
                            segmenter.close()
                            bitmap.recycle()
                        }
                    }
                    .addOnFailureListener {
                        segmenter.close()
                        bitmap.recycle()
                        reportError("No se pudo quitar el fondo. Revisá Internet y Google Play Services; si es la primera vez, esperá la descarga del modelo y volvé a intentar.")
                    }
            } catch (e: Exception) {
                reportError("No se pudo iniciar la eliminación del fondo.")
            }
        }
    }

    private fun loadSavedPage() {
        pageLoadGeneration++
        val generation = pageLoadGeneration
        pageReady = false

        try {
            if (currentFile.exists()) {
                web.loadDataWithBaseURL(
                    baseUrl,
                    currentFile.readText(Charsets.UTF_8),
                    "text/html",
                    "UTF-8",
                    null
                )
            } else {
                web.loadUrl(baseUrl)
            }
        } catch (_: Exception) {
            rollbackPage()
            return
        }

        mainHandler.postDelayed({
            if (generation == pageLoadGeneration && !pageReady) {
                rollbackPage()
            }
        }, 20000)
    }

    private fun rollbackPage() {
        pageLoadGeneration++
        pageReady = false

        if (backupFile.exists()) {
            currentFile.delete()
            if (backupFile.renameTo(currentFile)) {
                loadingFallback = true
                loadSavedPage()
                return
            }
        }

        if (!loadingFallback) {
            currentFile.delete()
            loadingFallback = true
            loadSavedPage()
        }
    }

    private fun synchronizeApkVersion() {
        val prefs = getSharedPreferences("amigoverso_updates", MODE_PRIVATE)
        val apkVersion = packageManager.getPackageInfo(packageName, 0).versionCode
        val previousApkVersion = prefs.getInt("apkVersionCode", 0)

        if (apkVersion > previousApkVersion) {
            currentFile.delete()
            pendingFile.delete()
            backupFile.delete()
            File(filesDir, "amigoverso.download").delete()

            val lastRemoteVersion = maxOf(
                prefs.getInt("versionCode", 0),
                13
            )

            prefs.edit()
                .putInt("apkVersionCode", apkVersion)
                .putInt("versionCode", lastRemoteVersion)
                .remove("pendingVersionCode")
                .remove("pendingSha256")
                .apply()
        }
    }

    private fun activatePendingUpdate() {
        if (!pendingFile.exists()) return

        val prefs = getSharedPreferences("amigoverso_updates", MODE_PRIVATE)

        try {
            val expectedHash = prefs.getString("pendingSha256", null)
            if (expectedHash.isNullOrBlank()) {
                pendingFile.delete()
                return
            }

            val actualHash = MessageDigest.getInstance("SHA-256")
                .digest(pendingFile.readBytes())
                .joinToString("") { "%02x".format(it) }

            if (actualHash != expectedHash) {
                pendingFile.delete()
                prefs.edit()
                    .remove("pendingVersionCode")
                    .remove("pendingSha256")
                    .apply()
                return
            }

            val pendingHtml = pendingFile.readText(Charsets.UTF_8)
            if (!pendingHtml.contains("id=\"aventura\"") ||
                !pendingHtml.contains("data-bottom=\"aventura\"")) {
                pendingFile.delete()
                prefs.edit().remove("pendingVersionCode").remove("pendingSha256").apply()
                return
            }

            if (backupFile.exists()) backupFile.delete()

            if (currentFile.exists() && !currentFile.renameTo(backupFile)) {
                return
            }

            if (!pendingFile.renameTo(currentFile)) {
                if (backupFile.exists()) backupFile.renameTo(currentFile)
                return
            }

        } catch (_: Exception) {
            if (!currentFile.exists() && backupFile.exists()) {
                backupFile.renameTo(currentFile)
            }
        }
    }

    private fun downloadBytes(address: String, maxBytes: Int): ByteArray {
        val connection = URL(address).openConnection() as HttpsURLConnection
        connection.connectTimeout = 70000
        connection.readTimeout = 70000
        connection.instanceFollowRedirects = false

        try {
            connection.connect()
            if (connection.url.protocol != "https" || connection.responseCode != 200) {
                throw Exception("No se pudo descargar la actualización.")
            }

            val output = ByteArrayOutputStream()
            connection.inputStream.use { input ->
                val buffer = ByteArray(8192)
                var total = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count == -1) break
                    total += count
                    if (total > maxBytes) throw Exception("Archivo demasiado grande.")
                    output.write(buffer, 0, count)
                }
            }
            return output.toByteArray()
        } finally {
            connection.disconnect()
        }
    }


    private fun verifyManifestSignature(manifestBytes: ByteArray, signatureBytes: ByteArray): Boolean {
        val publicKeyPem = """
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEZfhCuBxAVmbwL7RY4Lh9EXEONwpw
57j/AwUAG2PJt22U6gTBFdXczJcs8wgyk/q3HuVHKN1dOlHxIYqF9kDDcg==
-----END PUBLIC KEY-----
"""
        val encodedKey = publicKeyPem
            .replace("-----BEGIN PUBLIC KEY-----", "")
            .replace("-----END PUBLIC KEY-----", "")
            .replace("\\s".toRegex(), "")

        val keyBytes = Base64.decode(encodedKey, Base64.DEFAULT)
        val publicKey = KeyFactory.getInstance("EC")
            .generatePublic(X509EncodedKeySpec(keyBytes))

        val verifier = Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(publicKey)
        verifier.update(manifestBytes)
        return verifier.verify(signatureBytes)
    }

    private fun checkForUpdates() {
        Thread {
            try {
                val manifestBytes = downloadBytes(manifestUrl, 100000)
                val signatureBytes = downloadBytes(manifestSignatureUrl, 4096)

                if (!verifyManifestSignature(manifestBytes, signatureBytes)) {
                    throw Exception("La firma del manifiesto no es válida.")
                }

                val manifest = JSONObject(String(manifestBytes, Charsets.UTF_8))

                val remoteCode = manifest.getInt("versionCode")
                val filename = manifest.getString("archivo")
                val expectedHash = manifest.getString("sha256").lowercase()

                val prefs = getSharedPreferences("amigoverso_updates", MODE_PRIVATE)
                val installedCode = prefs.getInt("versionCode", 0)

                if (filename != "amigoverso.html") {
                    throw Exception("Nombre de actualización no válido.")
                }

                if (remoteCode <= installedCode) return@Thread

                val htmlBytes = downloadBytes(updateBaseUrl + filename, 2 * 1024 * 1024)
                val actualHash = MessageDigest.getInstance("SHA-256")
                    .digest(htmlBytes)
                    .joinToString("") { "%02x".format(it) }

                if (actualHash != expectedHash) {
                    throw Exception("La comprobación de integridad falló.")
                }

                val downloadedHtml = String(htmlBytes, Charsets.UTF_8)
                if (!downloadedHtml.contains("id=\"aventura\"") ||
                    !downloadedHtml.contains("data-bottom=\"aventura\"")) {
                    throw Exception("Actualización rechazada: falta Aventura.")
                }

                val tempFile = File(filesDir, "amigoverso.download")
                tempFile.writeBytes(htmlBytes)

                val downloadedHash = MessageDigest.getInstance("SHA-256")
                    .digest(tempFile.readBytes())
                    .joinToString("") { "%02x".format(it) }

                if (downloadedHash != expectedHash) {
                    tempFile.delete()
                    throw Exception("La descarga temporal no pasó la verificación.")
                }

                if (pendingFile.exists()) pendingFile.delete()
                if (!tempFile.renameTo(pendingFile)) {
                    tempFile.delete()
                    throw Exception("No se pudo guardar la actualización pendiente.")
                }

                prefs.edit()
                    .putInt("pendingVersionCode", remoteCode)
                    .putString("pendingSha256", expectedHash)
                    .apply()

            } catch (_: Exception) {
                // Si falla la conexión o la verificación, se conserva la versión instalada.
            }
        }.start()
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)

        if (requestCode == fileChooserRequestCode) {
            val result = if (resultCode == RESULT_OK) {
                val clip = data?.clipData
                if (clip != null) {
                    Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
                } else {
                    data?.data?.let { arrayOf(it) }
                }
            } else {
                null
            }

            filePathCallback?.onReceiveValue(result)
            filePathCallback = null
        }
    }

    @Deprecated("Deprecated in Android")
    override fun onBackPressed() {
        web.evaluateJavascript(
            "if(typeof amigoversoHandleBack==='function'){amigoversoHandleBack()}else{'EXIT'}"
        ) { result ->
            if (result == "\"EXIT\"") finish()
        }
    }
}
