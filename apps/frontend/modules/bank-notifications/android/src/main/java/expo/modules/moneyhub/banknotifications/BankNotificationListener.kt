package expo.modules.moneyhub.banknotifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.security.MessageDigest
import java.util.Date
import java.util.concurrent.Executors

internal fun sha256(value: String): String =
  MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

internal object BankNotificationEvents {
  private val main = Handler(Looper.getMainLooper())
  @Volatile var changed: (() -> Unit)? = null
  @Volatile var foreground = false

  fun emit() { main.post { changed?.invoke() } }
}

class BankNotificationListener : NotificationListenerService() {
  private val worker = Executors.newSingleThreadExecutor()

  override fun onNotificationPosted(notification: StatusBarNotification) {
    if (notification.packageName == packageName || notification.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0) return
    worker.execute {
      runCatching {
        val date = isoDate().format(Date(notification.postTime))
        val captured = BankNotificationStore.append(this, notification.packageName, notification.key, notification.postTime) { useAi ->
          val extras = notification.notification.extras
          val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty().take(160)
          val body = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT))
            ?.toString().orEmpty().take(540)
          val text = listOf(title, body).filter { it.isNotBlank() }.distinct().joinToString("\n")
          BankNotificationParser.capture(text, date, useAi)?.put("captureDate", date)
        } ?: return@runCatching
        if (!BankNotificationEvents.foreground) showAlert(this, captured.first, captured.second)
        BankNotificationEvents.emit()
      }
    }
  }

  override fun onNotificationRemoved(notification: StatusBarNotification) {
    if (notification.packageName == packageName) return
    worker.execute { runCatching { BankNotificationStore.removeActiveKey(this, notification.key) } }
  }

  override fun onListenerDisconnected() {
    worker.execute {
      runCatching { BankNotificationStore.clearRevokedAccess(this) }
      BankNotificationEvents.emit()
    }
  }

  override fun onDestroy() {
    worker.shutdown()
    super.onDestroy()
  }
}

private const val CHANNEL_ID = "bank-notification-review"

@Suppress("DEPRECATION")
private fun showAlert(context: Context, eventId: String, classified: Boolean) {
  if (Build.VERSION.SDK_INT >= 33 &&
    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
  val manager = context.getSystemService(NotificationManager::class.java)
  if (!manager.areNotificationsEnabled()) return
  val builder = if (Build.VERSION.SDK_INT >= 26) {
    manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Notificações bancárias", NotificationManager.IMPORTANCE_DEFAULT))
    Notification.Builder(context, CHANNEL_ID)
  } else Notification.Builder(context)
  val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
  launch.action = Intent.ACTION_VIEW
  launch.data = Uri.parse("moneyhub:///bank-notifications?event=$eventId")
  launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
  val review = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  val icon = android.R.drawable.ic_dialog_info
  val text = if (classified) "Movimentação bancária detectada" else "Notificação bancária para analisar"
  val alert = builder.setSmallIcon(icon).setContentTitle(text)
    .setContentIntent(review).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE)
    .addAction(Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource("android", icon), "Revisar", review).build())
    .build()
  manager.notify(BankNotificationStore.NOTIFICATION_ID, alert)
}
