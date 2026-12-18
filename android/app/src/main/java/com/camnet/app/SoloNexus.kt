package com.camnet.app

import android.app.AlertDialog
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.graphics.BitmapFactory
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.InputType
import android.util.Base64
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.security.KeyStore
import java.time.Instant
import java.util.UUID
import java.util.concurrent.FutureTask
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

/** Scoped Solo event transport and notification. Credentials never enter the WebView. */
internal class SoloNexus(private val activity: MainActivity) {
    private val prefs = activity.getSharedPreferences("solo_nexus", Context.MODE_PRIVATE)
    private val keyAlias = "camnet.solo.nexus"
    private val slots = Semaphore(5)
    private val active = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    private fun trusted(): Boolean =
        activity.webView.url == "file:///android_asset/public/solo.html"

    // JavaScript interfaces run on a background thread, while WebView state is UI-thread-only.
    private fun trustedCaller(): Boolean {
        val task = FutureTask { trusted() }
        activity.runOnUiThread(task)
        return runCatching { task.get(2, TimeUnit.SECONDS) }.getOrDefault(false)
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }

    private fun encrypt(token: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        return Base64.encodeToString(cipher.iv + cipher.doFinal(token.toByteArray()), Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        val bytes = Base64.decode(encoded, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        return String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
    }

    private fun validEndpoint(value: String): Boolean = runCatching {
        val uri = URI(value)
        uri.host != null && uri.userInfo == null && uri.query == null && uri.fragment == null &&
            uri.path == "/api/camnet/v1/events" &&
            (uri.scheme == "https" || (uri.scheme == "http" && uri.host in listOf("127.0.0.1", "localhost")))
    }.getOrDefault(false)

    fun configure() {
        activity.runOnUiThread {
            if (!trusted()) return@runOnUiThread
            val endpoint = EditText(activity).apply {
                hint = "Nexus event endpoint"
                setText(prefs.getString("endpoint", ""))
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            }
            val token = EditText(activity).apply {
                hint = "Scoped event credential"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            }
            val form = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                addView(endpoint)
                addView(token)
            }
            AlertDialog.Builder(activity).setTitle("Nexus AI prototype").setView(form)
                .setNegativeButton("Cancel", null)
                .setNeutralButton("Disable") { _, _ ->
                    prefs.edit().remove("endpoint").remove("credential").apply()
                }
                .setPositiveButton("Save") { _, _ ->
                    val url = endpoint.text.toString().trim()
                    val secret = token.text.toString().trim()
                    token.text.clear()
                    if (!validEndpoint(url) || secret.isEmpty()) {
                        Toast.makeText(activity, "Enter a valid endpoint and credential", Toast.LENGTH_LONG).show()
                    } else {
                        val saved = runCatching {
                            prefs.edit().putString("endpoint", url).putString("credential", encrypt(secret)).commit()
                        }.getOrDefault(false)
                        Toast.makeText(activity, if (saved) "Nexus configured" else "Nexus configuration failed", Toast.LENGTH_SHORT).show()
                    }
                }.show()
        }
    }

    fun deviceId(): String {
        if (!trustedCaller() || !prefs.contains("credential")) return ""
        return prefs.getString("device", null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString("device", it).apply()
        }
    }

    fun submit(raw: String): Boolean {
        if (!trustedCaller() || raw.length > 1_048_576) return false
        val endpoint = prefs.getString("endpoint", "") ?: return false
        val credential = prefs.getString("credential", "") ?: return false
        if (!validEndpoint(endpoint) || credential.isEmpty()) return false
        val event = runCatching { JSONObject(raw) }.getOrNull() ?: return false
        val id = event.optString("event_id")
        if (runCatching { UUID.fromString(id) }.isFailure || event.optString("device_id") != deviceId()) return false
        val snapshot = runCatching {
            val bytes = Base64.decode(event.getJSONObject("snapshot").getString("data"), Base64.DEFAULT)
            require(bytes.size <= 524288)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        }.getOrNull() ?: return false
        val time = runCatching { Instant.parse(event.getString("detected_at")).toEpochMilli() }.getOrNull() ?: return false
        if (!active.add(id)) return true
        if (!slots.tryAcquire()) { active.remove(id); return false }
        val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(NotificationChannel("camnet_nexus", "Nexus AI alerts", NotificationManager.IMPORTANCE_HIGH))
        fun notify(text: String, final: Boolean) {
            val builder = NotificationCompat.Builder(activity, "camnet_nexus")
                .setSmallIcon(android.R.drawable.ic_menu_camera)
                .setContentTitle(if (final) "CamNet Nexus" else "CamNet motion")
                .setContentText(text).setWhen(time).setShowWhen(true)
                .setOnlyAlertOnce(true).setAutoCancel(true)
                .setStyle(NotificationCompat.BigPictureStyle().bigPicture(snapshot).setSummaryText(text))
            runCatching { manager.notify(id, 1, builder.build()) }
        }
        notify("Motion detected — AI pending", false)
        thread(name = "CamNet-Solo-Nexus") {
            var result = "AI unavailable"
            try {
                val token = decrypt(credential)
                for (attempt in 0..2) {
                    val reply = post(endpoint, token, raw, id)
                    result = reply.first
                    if (!reply.second || attempt == 2) break
                    Thread.sleep(2000L * (attempt + 1))
                }
            } catch (_: Exception) {
                result = "AI unavailable"
            } finally {
                notify(result, true)
                val script = "window.__soloNexusResult?.(" + JSONObject.quote(id) + "," + JSONObject.quote(result) + ")"
                activity.runOnUiThread {
                    if (trusted()) activity.webView.evaluateJavascript(script, null)
                }
                active.remove(id)
                slots.release()
            }
        }
        return true
    }

    private fun post(endpoint: String, token: String, raw: String, id: String): Pair<String, Boolean> {
        val connection = URI(endpoint).toURL().openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5000
            connection.readTimeout = 75000
            connection.requestMethod = "POST"
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.doOutput = true
            val bytes = raw.toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
            val code = connection.responseCode
            if (code != 200) return "Nexus HTTP $code" to (code in listOf(409, 429, 502, 503))
            val response = JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            val text = response.optString("analysis")
            if (response.optString("event_id") != id || response.optString("status") !in listOf("ok", "duplicate") ||
                response.optString("analysis_status") != "ok" || text.isBlank()) return "Invalid AI response" to false
            return text to false
        } catch (_: Exception) {
            return "Nexus unreachable or timed out" to true
        } finally {
            connection.disconnect()
        }
    }
}
