package ai.l0ng.openidea.mobile

import android.app.Activity
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.Executors

@InvokeArg
class SshKeyArgs {
  lateinit var key: String
  var data: String? = null
}

// Called only by the Rust SSH signer. No webview permission is granted for this plugin.
@TauriPlugin
class SshKeyPlugin(activity: Activity) : Plugin(activity) {
  private companion object {
    const val STORE = "AndroidKeyStore"
    val worker = Executors.newSingleThreadExecutor()
  }

  @Command
  fun publicKey(invoke: Invoke) = withKey(invoke) { store, alias, _ ->
    if (!store.containsAlias(alias)) {
      val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .build()
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).apply {
        initialize(spec)
        generateKeyPair()
      }
    }
    store.getCertificate(alias).publicKey.encoded
  }

  @Command
  fun sign(invoke: Invoke) = withKey(invoke) { store, alias, args ->
    val data = Base64.decode(requireNotNull(args.data), Base64.NO_WRAP)
    Signature.getInstance("SHA256withECDSA").run {
      initSign(store.getKey(alias, null) as PrivateKey)
      update(data)
      sign()
    }
  }

  private fun withKey(invoke: Invoke, apply: (KeyStore, String, SshKeyArgs) -> ByteArray) {
    worker.execute {
      try {
        val args = invoke.parseArgs(SshKeyArgs::class.java)
        require(args.key == "phone" || args.key == "work")
        val store = KeyStore.getInstance(STORE).apply { load(null) }
        val result = apply(store, "ai.l0ng.openidea.mobile.ssh.p256.${args.key}", args)
        invoke.resolve(JSObject().put("data", Base64.encodeToString(result, Base64.NO_WRAP)))
      } catch (_: Exception) {
        invoke.reject("SSH key unavailable")
      }
    }
  }
}
