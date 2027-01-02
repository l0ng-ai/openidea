package ai.l0ng.openidea.mobile

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.core.graphics.ColorUtils
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class SystemBarsArgs {
  lateinit var color: List<Int>
}

@InvokeArg
class HapticArgs {
  var kind: String = "selection"
}

@TauriPlugin
class SystemBarsPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun setColor(invoke: Invoke) {
    val args = invoke.parseArgs(SystemBarsArgs::class.java)
    if (args.color.size != 3 || args.color.any { it !in 0..255 }) {
      invoke.reject("Invalid system bar color")
      return
    }
    val color = Color.rgb(args.color[0], args.color[1], args.color[2])
    activity.runOnUiThread {
      activity.findViewById<View>(android.R.id.content).setBackgroundColor(color)
      val light = ColorUtils.calculateLuminance(color) > 0.179
      val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      controller.isAppearanceLightStatusBars = light
      controller.isAppearanceLightNavigationBars = light
      (activity as? MainActivity)?.applyTopInset()
      invoke.resolve()
    }
  }

  @Command
  fun haptic(invoke: Invoke) {
    val args = invoke.parseArgs(HapticArgs::class.java)
    val constant = when (args.kind) {
      "longPress" -> HapticFeedbackConstants.LONG_PRESS
      "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        HapticFeedbackConstants.CONFIRM
      } else {
        HapticFeedbackConstants.VIRTUAL_KEY
      }
      "impact" -> HapticFeedbackConstants.CONTEXT_CLICK
      else -> HapticFeedbackConstants.CLOCK_TICK
    }
    activity.runOnUiThread {
      activity.window.decorView.performHapticFeedback(constant)
      invoke.resolve()
    }
  }
}
