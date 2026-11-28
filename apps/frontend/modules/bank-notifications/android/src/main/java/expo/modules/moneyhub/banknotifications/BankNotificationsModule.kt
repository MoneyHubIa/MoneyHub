package expo.modules.moneyhub.banknotifications

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject

class BankNotificationsModule : Module() {
  private val context get() = requireNotNull(appContext.reactContext).applicationContext

  override fun definition() = ModuleDefinition {
    Name("MoneyHubBankNotifications")
    Events("onBankNotificationChange")

    OnStartObserving("onBankNotificationChange") {
      BankNotificationEvents.changed = { sendEvent("onBankNotificationChange") }
    }
    OnStopObserving("onBankNotificationChange") { BankNotificationEvents.changed = null }
    OnActivityEntersForeground { BankNotificationEvents.foreground = true }
    OnActivityEntersBackground { BankNotificationEvents.foreground = false }
    OnActivityDestroys { BankNotificationEvents.foreground = false }

    AsyncFunction("setOwner") { owner: String? -> BankNotificationStore.setOwner(context, owner) }

    AsyncFunction("snapshot") { owner: String ->
      BankNotificationStore.snapshot(context, owner)
        .put("accessGranted", BankNotificationStore.accessGranted(context))
        .put("alertsEnabled", context.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
        .toString()
    }

    AsyncFunction("saveSettings") { owner: String, config: String? ->
      val result = BankNotificationStore.setConfig(context, owner, config)?.toString()
      BankNotificationEvents.emit()
      result
    }

    AsyncFunction("acknowledge") { owner: String, scopeId: String, eventId: String ->
      BankNotificationStore.acknowledge(context, owner, scopeId, eventId)
    }

    AsyncFunction("listApps") {
      val packageManager = context.packageManager
      val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
      val apps = packageManager.queryIntentActivities(intent, 0)
        .distinctBy { it.activityInfo.packageName }
        .filter { it.activityInfo.packageName != context.packageName }
        .map { it.activityInfo.packageName to it.loadLabel(packageManager).toString() }
        .sortedBy { it.second.lowercase() }
      JSONArray().apply {
        apps.forEach { (packageName, name) -> put(JSONObject().put("packageName", packageName).put("name", name)) }
      }.toString()
    }

    Function("openNotificationAccess") {
      appContext.currentActivity?.let { activity ->
        activity.runOnUiThread { activity.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
      }
    }

    Function("requestAlerts") {
      val activity = appContext.currentActivity ?: return@Function null
      activity.runOnUiThread {
        if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
          activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7402)
        } else {
          val intent = if (Build.VERSION.SDK_INT >= 26)
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
          else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${activity.packageName}"))
          activity.startActivity(intent)
        }
      }
      null
    }
  }
}
