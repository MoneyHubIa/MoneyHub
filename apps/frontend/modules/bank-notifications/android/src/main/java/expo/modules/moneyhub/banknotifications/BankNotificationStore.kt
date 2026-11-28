package expo.modules.moneyhub.banknotifications

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object BankNotificationStore {
  private const val KEY_ALIAS = "moneyhub-bank-notifications"
  private const val MAX_AGE = 7L * 24 * 60 * 60 * 1000
  private const val MAX_EVENTS = 100
  const val NOTIFICATION_ID = 7402

  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "bank-notifications.bin"))

  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
      init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build())
    }.generateKey()
  }

  private fun read(context: Context): JSONObject {
    if (!file(context).baseFile.exists()) return JSONObject()
    return runCatching {
      val bytes = file(context).readFully()
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
      JSONObject(cipher.doFinal(bytes.copyOfRange(12, bytes.size)).toString(Charsets.UTF_8))
    }.getOrElse {
      file(context).delete()
      cancelAlert(context)
      JSONObject()
    }
  }

  private fun write(context: Context, state: JSONObject) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key())
    val payload = cipher.iv + cipher.doFinal(state.toString().toByteArray(Charsets.UTF_8))
    val target = file(context)
    val output = target.startWrite()
    try {
      output.write(payload)
      target.finishWrite(output)
    } catch (error: Exception) {
      target.failWrite(output)
      throw error
    }
  }

  fun accessGranted(context: Context): Boolean {
    val listener = ComponentName(context, BankNotificationListener::class.java)
    if (Build.VERSION.SDK_INT >= 27) {
      return context.getSystemService(NotificationManager::class.java).isNotificationListenerAccessGranted(listener)
    }
    return Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
      ?.split(':')?.any { ComponentName.unflattenFromString(it) == listener } == true
  }

  private fun cancelAlert(context: Context) {
    context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
  }

  @Synchronized
  fun setOwner(context: Context, owner: String?) {
    if (owner == null) {
      file(context).delete()
      cancelAlert(context)
      return
    }
    if (read(context).optString("owner") == owner) return
    file(context).delete()
    cancelAlert(context)
    write(context, JSONObject().put("owner", owner))
  }

  @Synchronized
  fun setConfig(context: Context, owner: String, configJson: String?): JSONObject? {
    val state = read(context)
    check(state.optString("owner") == owner) { "A sessão do MoneyHub mudou." }
    val config = configJson?.let {
      JSONObject(it).put("activatedAt", System.currentTimeMillis()).put("scopeId", UUID.randomUUID().toString())
    }
    state.put("config", config).remove("events")
    state.remove("seen")
    write(context, state)
    cancelAlert(context)
    return config
  }

  @Synchronized
  fun clearRevokedAccess(context: Context) {
    if (accessGranted(context)) return
    val state = read(context)
    val events = state.remove("events")
    val seen = state.remove("seen")
    if (events != null || seen != null) write(context, state)
    cancelAlert(context)
  }

  @Synchronized
  fun snapshot(context: Context, owner: String): JSONObject {
    clearRevokedAccess(context)
    val state = read(context)
    if (state.optString("owner") != owner) return JSONObject()
    val events = state.optJSONArray("events") ?: JSONArray()
    val current = recentEvents(events, System.currentTimeMillis())
    if (current.length() != events.length()) {
      write(context, state.put("events", current))
      if (current.length() == 0) cancelAlert(context)
    }
    return JSONObject().put("config", state.optJSONObject("config")).put("events", current)
  }

  @Synchronized
  fun append(
    context: Context, packageName: String, key: String, postedAt: Long,
    parse: (allowAnalysis: Boolean) -> JSONObject?
  ): Pair<String, Boolean>? {
    if (!accessGranted(context)) return null
    val state = read(context)
    val settings = state.optJSONObject("config") ?: return null
    if (settings.optJSONObject("sources")?.has(packageName) != true || postedAt < settings.getLong("activatedAt")) return null
    val event = parse(settings.optBoolean("allowAnalysis")) ?: return null
    val now = System.currentTimeMillis()
    val seen = state.optJSONObject("seen") ?: JSONObject()
    val signature = event.optJSONObject("movement")?.toString() ?: event.getString("messageForAnalysis")
    val reference = event.optString("bankReference")
    val referenceIsGlobal = reference.matches(Regex("[ED][A-Z0-9]{31}"))
    val referenceHash = if (referenceIsGlobal) sha256(reference)
      else reference.takeIf { it.isNotEmpty() }?.let { sha256("$packageName:$it") }
    if (referenceHash != null) event.put("bankReference", referenceHash).put("bankReferenceIsGlobal", referenceIsGlobal)
    val digest = referenceHash ?: sha256(signature + event.optString("cardDigits") + event.optString("otherAccountDigits"))
    val keyHash = sha256(key)
    val previous = seen.optJSONObject(keyHash)
    if (previous != null && now - previous.optLong("seenAt") < MAX_AGE
      && (previous.optString("digest") == digest || previous.optLong("postedAt") == postedAt)) return null

    val eventId = UUID.randomUUID().toString()
    val events = recentEvents(state.optJSONArray("events") ?: JSONArray(), now)
    if (events.length() == MAX_EVENTS) events.remove(0)
    event.put("eventId", eventId).put("packageName", packageName).put("postedAt", postedAt)
    events.put(event)
    val recentKeys = seen.keys().asSequence().filter { now - seen.getJSONObject(it).getLong("seenAt") < MAX_AGE }
      .sortedByDescending { seen.getJSONObject(it).getLong("seenAt") }.take(MAX_EVENTS * 2).toList()
    val recent = JSONObject()
    recentKeys.forEach { recent.put(it, seen.getJSONObject(it)) }
    recent.put(keyHash, JSONObject().put("digest", digest).put("seenAt", now).put("postedAt", postedAt))
    write(context, state.put("events", events).put("seen", recent))
    return eventId to event.has("movement")
  }

  @Synchronized
  fun removeActiveKey(context: Context, key: String) {
    val state = read(context)
    val seen = state.optJSONObject("seen") ?: return
    if (seen.remove(sha256(key)) != null) write(context, state)
  }

  @Synchronized
  fun acknowledge(context: Context, owner: String, scopeId: String, eventId: String) {
    val state = read(context)
    if (state.optString("owner") != owner || state.optJSONObject("config")?.optString("scopeId") != scopeId) return
    val events = state.optJSONArray("events") ?: return
    val keep = JSONArray()
    for (index in 0 until events.length()) {
      events.getJSONObject(index).takeUnless { it.getString("eventId") == eventId }?.let { keep.put(it) }
    }
    if (keep.length() == events.length()) return
    write(context, state.put("events", keep))
    if (keep.length() == 0) cancelAlert(context)
  }

  private fun recentEvents(events: JSONArray, now: Long): JSONArray {
    val current = JSONArray()
    for (index in 0 until events.length()) {
      val event = events.getJSONObject(index)
      if (now - event.getLong("postedAt") < MAX_AGE) current.put(event)
    }
    return current
  }
}
