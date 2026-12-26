package ai.l0ng.openidea.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.concurrent.Executors

@InvokeArg
class SaveDownloadArgs {
  lateinit var tempPath: String
  lateinit var fileName: String
  var mimeType: String? = null
}

// Called only by the Rust mobile download command. No webview permission is granted for this plugin.
@TauriPlugin
class FileDownloadPlugin(private val activity: Activity) : Plugin(activity) {
  private companion object {
    val worker = Executors.newSingleThreadExecutor()
    const val MAX_COLLISIONS = 10_000
    const val COPY_BUFFER_BYTES = 64 * 1024
  }

  @Command
  fun saveToDownloads(invoke: Invoke) {
    val args = invoke.parseArgs(SaveDownloadArgs::class.java)
    worker.execute {
      try {
        val source = validatedSource(args.tempPath)
        val fileName = sanitizeFileName(args.fileName)
        val mime = resolveMimeType(fileName, args.mimeType)
        val savedName = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          saveWithMediaStore(source, fileName, mime)
        } else {
          saveLegacy(source, fileName, mime)
        }
        invoke.resolve(JSObject().put("name", savedName).put("location", "Downloads"))
      } catch (e: Exception) {
        invoke.reject(e.message ?: "Cannot save file to Downloads")
      }
    }
  }

  private fun validatedSource(path: String): File {
    val source = File(path).canonicalFile
    val cacheRoot = activity.cacheDir.canonicalFile
    val allowedPrefix = cacheRoot.path + File.separator
    if (!source.path.startsWith(allowedPrefix) || !source.isFile) {
      throw IOException("Invalid temporary download file")
    }
    return source
  }

  private fun sanitizeFileName(raw: String): String {
    val base = File(raw.replace('\\', '/')).name.trim()
      .filter { !it.isISOControl() && it != '/' && it != '\\' }
    return if (base.isEmpty() || base == "." || base == "..") "download" else base
  }

  private fun resolveMimeType(fileName: String, hinted: String?): String {
    if (!hinted.isNullOrBlank() && hinted != "application/octet-stream") return hinted
    val dot = fileName.lastIndexOf('.')
    if (dot > 0 && dot < fileName.length - 1) {
      val ext = fileName.substring(dot + 1).lowercase(Locale.ROOT)
      MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
    }
    return "application/octet-stream"
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private fun saveWithMediaStore(source: File, fileName: String, mime: String): String {
    val resolver = activity.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Downloads.DISPLAY_NAME, fileName)
      put(MediaStore.Downloads.MIME_TYPE, mime)
      put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
      put(MediaStore.Downloads.IS_PENDING, 1)
    }
    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IOException("Cannot create entry in Downloads")
    try {
      val output = resolver.openOutputStream(uri)
        ?: throw IOException("Cannot open Downloads entry for writing")
      output.use { out ->
        FileInputStream(source).use { input ->
          input.copyTo(out, COPY_BUFFER_BYTES)
        }
      }
      val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
      resolver.update(uri, done, null, null)
      return queryDisplayName(uri) ?: fileName
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private fun queryDisplayName(uri: android.net.Uri): String? {
    activity.contentResolver.query(
      uri,
      arrayOf(MediaStore.Downloads.DISPLAY_NAME),
      null,
      null,
      null,
    )?.use { cursor ->
      if (cursor.moveToFirst()) {
        val index = cursor.getColumnIndex(MediaStore.Downloads.DISPLAY_NAME)
        if (index >= 0) return cursor.getString(index)
      }
    }
    return null
  }

  @Suppress("DEPRECATION")
  private fun saveLegacy(source: File, fileName: String, mime: String): String {
    val hasLegacyPermission = ContextCompat.checkSelfPermission(
      activity,
      Manifest.permission.WRITE_EXTERNAL_STORAGE,
    ) == PackageManager.PERMISSION_GRANTED
    val publicDir = if (hasLegacyPermission) {
      Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
    } else {
      null
    }
    val dir = publicDir?.takeIf { it.exists() || it.mkdirs() }
      ?: activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
      ?: throw IOException("Downloads directory is unavailable")
    if (!dir.exists() && !dir.mkdirs()) throw IOException("Cannot create Downloads directory")

    val dest = allocateUniqueFile(dir, fileName)
    try {
      FileOutputStream(dest).use { out ->
        FileInputStream(source).use { input ->
          input.copyTo(out, COPY_BUFFER_BYTES)
        }
      }
    } catch (e: Exception) {
      dest.delete()
      throw e
    }
    if (publicDir != null && dir == publicDir) {
      MediaScannerConnection.scanFile(activity, arrayOf(dest.absolutePath), arrayOf(mime), null)
    }
    return dest.name
  }

  private fun allocateUniqueFile(dir: File, fileName: String): File {
    val dot = fileName.lastIndexOf('.')
    val hasExt = dot > 0 && dot < fileName.length - 1
    val stem = if (hasExt) fileName.substring(0, dot) else fileName
    val ext = if (hasExt) fileName.substring(dot) else ""
    for (attempt in 0 until MAX_COLLISIONS) {
      val name = if (attempt == 0) fileName else "$stem ($attempt)$ext"
      val candidate = File(dir, name)
      if (candidate.createNewFile()) return candidate
    }
    throw IOException("Too many files named $fileName in Downloads")
  }
}
