package ai.l0ng.openidea.mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.BackEventCompat
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var webViewRef: WebView? = null
  private var topInsetDp: Float = 0f
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var lastNetworkKey: String? = null
  private var lastOnline: Boolean? = null

  fun applyTopInset() {
    val webView = webViewRef ?: return
    val dp = topInsetDp
    webView.post {
      webView.evaluateJavascript(
        "document.documentElement.style.setProperty('--android-safe-top', '${dp}px')",
        null,
      )
    }
  }

  private fun dispatchNetworkChange(online: Boolean, changed: Boolean) {
    val webView = webViewRef ?: return
    webView.post {
      webView.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('openidea:network-change', { detail: { online: $online, changed: $changed } }))",
        null,
      )
    }
  }

  private fun isCurrentlyOnline(cm: ConnectivityManager): Boolean {
    val active = cm.activeNetwork ?: return false
    val caps = cm.getNetworkCapabilities(active) ?: return false
    return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
  }

  private fun registerNetworkCallback() {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    connectivityManager = cm
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val key = network.toString()
        val changed = lastNetworkKey != null && lastNetworkKey != key
        val wasOffline = lastOnline == false
        lastNetworkKey = key
        lastOnline = true
        if (changed || wasOffline) {
          dispatchNetworkChange(online = true, changed = true)
        }
      }

      override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
        val key = "${network}:${linkProperties.interfaceName}:${linkProperties.linkAddresses.size}"
        if (lastNetworkKey != null && lastNetworkKey != key) {
          lastNetworkKey = key
          lastOnline = true
          dispatchNetworkChange(online = true, changed = true)
        } else if (lastNetworkKey == null) {
          lastNetworkKey = key
          lastOnline = true
        }
      }

      override fun onLost(network: Network) {
        val stillOnline = isCurrentlyOnline(cm)
        if (!stillOnline) {
          if (lastOnline != false) {
            lastOnline = false
            dispatchNetworkChange(online = false, changed = true)
          }
        } else {
          // Switched to another active network (e.g. Wi-Fi dropped to 5G).
          lastOnline = true
          dispatchNetworkChange(online = true, changed = true)
        }
      }
    }
    try {
      cm.registerDefaultNetworkCallback(callback)
      networkCallback = callback
    } catch (_: Exception) {
      // Fall back to WebView online/offline events if the OS restricts network callbacks.
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView
    if (BuildConfig.DEBUG) {
      WebView.setWebContentsDebuggingEnabled(true)
    }
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    webView.isVerticalScrollBarEnabled = false
    webView.isHorizontalScrollBarEnabled = false
    applyTopInset()
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackStarted(backEvent: BackEventCompat) {
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('openidea:android-back-progress', { detail: { progress: 0, edge: ${backEvent.swipeEdge} } }))",
          null,
        )
      }

      override fun handleOnBackProgressed(backEvent: BackEventCompat) {
        val p = backEvent.progress.coerceIn(0f, 1f)
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('openidea:android-back-progress', { detail: { progress: $p, edge: ${backEvent.swipeEdge} } }))",
          null,
        )
      }

      override fun handleOnBackCancelled() {
        webView.evaluateJavascript(
          "window.dispatchEvent(new Event('openidea:android-back-cancel'))",
          null,
        )
      }

      override fun handleOnBackPressed() {
        webView.evaluateJavascript(
          "window.dispatchEvent(new Event('openidea:android-back', { cancelable: true }))"
        ) { unhandled ->
          if (unhandled == "true") moveTaskToBack(true)
        }
      }
    })
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    registerNetworkCallback()

    // Extend the WebView behind the transparent status bar so project header gradients flow
    // seamlessly to the top edge, while injecting the exact top inset into CSS (--android-safe-top).
    // Keep native padding for bottom gesture bar, IME keyboard, and side cutouts.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val safe = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      topInsetDp = safe.top / density
      view.setPadding(safe.left, 0, safe.right, safe.bottom)
      applyTopInset()
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  override fun onDestroy() {
    networkCallback?.let { cb ->
      try {
        connectivityManager?.unregisterNetworkCallback(cb)
      } catch (_: Exception) {
        // Ignore if already unregistered.
      }
    }
    networkCallback = null
    super.onDestroy()
  }
}
