package ua.rodiva.nativebridge;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.webkit.WebView;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Нативні можливості RODIVA на Android, яких немає у WebView:
 * друк сторінки, збереження файлу в обрану папку, відкриття файлу іншою програмою,
 * зовнішні посилання, озвучування тексту (WebView не має speechSynthesis) і запити до сервера RODIVA коледжу
 * (застосунок у режимі «через сервер»: сертифікат RODIVA, встановлений користувачем, — див. network_security_config).
 */
@CapacitorPlugin(name = "RodivaNative")
public class RodivaNativePlugin extends Plugin {

    private static final String SHARE_DIR = "rodiva-share";

    private TextToSpeech tts;
    private volatile Boolean ttsReady = null;
    private final List<Runnable> ttsWaiting = new ArrayList<>();
    private final Map<String, PluginCall> speaking = new ConcurrentHashMap<>();
    /** запити до сервера — паралельно, не в черзі інших викликів плагіна */
    private final ExecutorService http = Executors.newFixedThreadPool(4);

    // ── сервер коледжу ─────────────────────────────────────────────────────────
    /** HTTP-запит до сервера RODIVA; тіло запиту й відповіді — base64, cookie керує застосунок (без автоматичних). */
    @PluginMethod
    public void httpRequest(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) {
            call.reject("Потрібна адреса https://");
            return;
        }
        http.execute(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) java.net.URI.create(url).toURL().openConnection();
                int timeout = call.getInt("timeout", 30000);
                c.setConnectTimeout(timeout);
                c.setReadTimeout(timeout * 2);
                c.setUseCaches(false);
                c.setInstanceFollowRedirects(false);
                c.setRequestMethod(call.getString("method", "GET"));
                JSObject headers = call.getObject("headers", new JSObject());
                java.util.Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    c.setRequestProperty(k, headers.getString(k));
                }
                String body = call.getString("body");
                if (body != null) {
                    byte[] bytes = Base64.decode(body, Base64.DEFAULT);
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream out = c.getOutputStream()) {
                        out.write(bytes);
                    }
                }
                int status = c.getResponseCode();
                InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                if (in != null) {
                    try (InputStream is = in) {
                        byte[] chunk = new byte[16384];
                        int n;
                        while ((n = is.read(chunk)) > 0) buf.write(chunk, 0, n);
                    }
                }
                JSObject outHeaders = new JSObject();
                for (Map.Entry<String, List<String>> h : c.getHeaderFields().entrySet()) {
                    if (h.getKey() == null || h.getValue() == null) continue;
                    JSArray values = new JSArray();
                    for (String v : h.getValue()) values.put(v);
                    outHeaders.put(h.getKey().toLowerCase(Locale.ROOT), values);
                }
                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("headers", outHeaders);
                ret.put("body", Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName(), "NETWORK");
            } finally {
                if (c != null) c.disconnect();
            }
        });
    }

    // ── друк ───────────────────────────────────────────────────────────────────
    @PluginMethod
    public void print(PluginCall call) {
        String name = call.getString("name", "RODIVA");
        getActivity()
            .runOnUiThread(() -> {
                try {
                    WebView webView = getBridge().getWebView();
                    PrintManager pm = (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
                    PrintDocumentAdapter adapter = webView.createPrintDocumentAdapter(name);
                    pm.print(name, adapter, new PrintAttributes.Builder().build());
                    call.resolve();
                } catch (Exception e) {
                    call.reject("Не вдалося відкрити друк: " + e.getMessage());
                }
            });
    }

    // ── файли ──────────────────────────────────────────────────────────────────
    /** Зберегти файл: системне вікно «Зберегти як» (папка «Завантаження», Диск тощо). */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = safeName(call.getString("name", "RODIVA"));
        String mime = mimeOf(call.getString("mimeType"), name);
        if (call.getString("data") == null) {
            call.reject("Немає даних файлу");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mime);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(call, intent, "onSaveFile");
        } catch (ActivityNotFoundException e) {
            // немає системного вибору папки — пропонуємо надіслати файл іншій програмі
            shareFile(call);
        }
    }

    @ActivityCallback
    private void onSaveFile(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("saved", false);
            call.resolve(ret);
            return;
        }
        Uri uri = result.getData().getData();
        try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
            if (out == null) throw new IllegalStateException("немає доступу до файлу");
            out.write(Base64.decode(call.getString("data"), Base64.DEFAULT));
            JSObject ret = new JSObject();
            ret.put("saved", true);
            ret.put("uri", uri.toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Не вдалося зберегти файл: " + e.getMessage());
        }
    }

    /** Відкрити файл програмою телефона (фото — у галереї, таблицю — в офісній програмі тощо). */
    @PluginMethod
    public void openFile(PluginCall call) {
        try {
            String name = safeName(call.getString("name", "RODIVA"));
            String mime = mimeOf(call.getString("mimeType"), name);
            Uri uri = writeShared(name, call.getString("data"));
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, mime);
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getActivity().startActivity(Intent.createChooser(view, name));
            } catch (ActivityNotFoundException e) {
                shareFile(call);
                return;
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Не вдалося відкрити файл: " + e.getMessage());
        }
    }

    /** Надіслати файл (пошта, месенджер, Диск). */
    @PluginMethod
    public void shareFile(PluginCall call) {
        try {
            String name = safeName(call.getString("name", "RODIVA"));
            String mime = mimeOf(call.getString("mimeType"), name);
            Uri uri = writeShared(name, call.getString("data"));
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, name);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(chooser);
            JSObject ret = new JSObject();
            ret.put("saved", false);
            ret.put("shared", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Не вдалося надіслати файл: " + e.getMessage());
        }
    }

    private Uri writeShared(String name, String data) throws Exception {
        if (data == null) throw new IllegalArgumentException("Немає даних файлу");
        File dir = new File(getContext().getCacheDir(), SHARE_DIR);
        if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("немає місця для тимчасового файлу");
        // попередні тимчасові файли більше не потрібні
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) if (System.currentTimeMillis() - f.lastModified() > 24 * 3600 * 1000L) f.delete();
        File file = new File(dir, name);
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(Base64.decode(data, Base64.DEFAULT));
        }
        return FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
    }

    private static String safeName(String name) {
        String n = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]+", "-").trim();
        return n.isEmpty() ? "RODIVA" : n;
    }

    private static String mimeOf(String mime, String name) {
        if (mime != null && !mime.isEmpty()) return mime.split(";")[0].trim();
        int dot = name.lastIndexOf('.');
        String guess = dot >= 0 ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT)) : null;
        return guess != null ? guess : "application/octet-stream";
    }

    // ── зовнішні посилання ─────────────────────────────────────────────────────
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null) {
            call.reject("Немає адреси");
            return;
        }
        // лише звичайні зовнішні посилання — не intent:, file:, content: (інші програми й файли застосунку)
        String scheme = Uri.parse(url).getScheme();
        if (scheme == null || !scheme.toLowerCase(java.util.Locale.ROOT).matches("https?|mailto|tel|geo|sms")) {
            call.reject("Це посилання RODIVA не відкриває");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Немає програми, яка відкриє це посилання");
        }
    }

    // ── озвучування тексту ─────────────────────────────────────────────────────
    private void withTts(PluginCall call, Runnable action) {
        synchronized (ttsWaiting) {
            if (Boolean.TRUE.equals(ttsReady)) {
                action.run();
                return;
            }
            if (Boolean.FALSE.equals(ttsReady)) {
                call.reject("На телефоні немає синтезу мовлення. Встановіть «Speech Services by Google» і український голос у налаштуваннях телефона.");
                return;
            }
            ttsWaiting.add(action);
            if (tts != null) return;
        }
        tts = new TextToSpeech(getContext(), (status) -> {
            List<Runnable> run;
            synchronized (ttsWaiting) {
                ttsReady = status == TextToSpeech.SUCCESS;
                run = new ArrayList<>(ttsWaiting);
                ttsWaiting.clear();
            }
            if (Boolean.TRUE.equals(ttsReady)) {
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override
                    public void onStart(String id) {}

                    @Override
                    public void onDone(String id) {
                        finish(id, false);
                    }

                    @Override
                    public void onStop(String id, boolean interrupted) {
                        finish(id, true);
                    }

                    @Override
                    @Deprecated
                    public void onError(String id) {
                        PluginCall c = speaking.remove(id);
                        if (c != null) c.reject("Помилка синтезу мовлення");
                    }

                    @Override
                    public void onError(String id, int errorCode) {
                        PluginCall c = speaking.remove(id);
                        if (c != null) c.reject("Помилка синтезу мовлення (" + errorCode + ")");
                    }
                });
            }
            for (Runnable r : run) r.run();
        });
    }

    private void finish(String id, boolean interrupted) {
        PluginCall c = speaking.remove(id);
        if (c == null) return;
        JSObject ret = new JSObject();
        ret.put("interrupted", interrupted);
        c.resolve(ret);
    }

    /** Прочитати текст; обіцянка виконується, коли текст дочитано або зупинено. */
    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "");
        withTts(call, () -> {
            if (!Boolean.TRUE.equals(ttsReady)) {
                call.reject("На телефоні немає синтезу мовлення");
                return;
            }
            Locale locale = Locale.forLanguageTag(call.getString("lang", "uk-UA"));
            int lang = tts.setLanguage(locale);
            if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) tts.setLanguage(Locale.getDefault());
            Double rate = call.getDouble("rate");
            tts.setSpeechRate(rate == null ? 1.0f : rate.floatValue());
            String id = UUID.randomUUID().toString();
            speaking.put(id, call);
            Bundle params = new Bundle();
            int queued = tts.speak(text, TextToSpeech.QUEUE_ADD, params, id);
            if (queued != TextToSpeech.SUCCESS) {
                speaking.remove(id);
                call.reject("Не вдалося прочитати текст");
            }
        });
    }

    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        if (tts != null && Boolean.TRUE.equals(ttsReady)) tts.stop();
        for (String id : speaking.keySet()) finish(id, true);
        call.resolve();
    }

    /** Мови голосів на телефоні, наприклад ["uk-UA", "en-US"]. */
    @PluginMethod
    public void getSpeechLanguages(PluginCall call) {
        withTts(call, () -> {
            JSArray langs = new JSArray();
            JSObject ret = new JSObject();
            if (!Boolean.TRUE.equals(ttsReady)) {
                ret.put("languages", langs);
                call.resolve(ret);
                return;
            }
            Set<String> seen = new TreeSet<>();
            try {
                Set<Voice> voices = tts.getVoices();
                if (voices != null) for (Voice v : voices) {
                    if (v.isNetworkConnectionRequired() && v.getFeatures() != null && v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
                    seen.add(v.getLocale().toLanguageTag());
                }
            } catch (Exception ignored) {
                /* деякі рушії не повідомляють голоси */
            }
            int uk = tts.isLanguageAvailable(Locale.forLanguageTag("uk-UA"));
            if (uk >= TextToSpeech.LANG_AVAILABLE) seen.add("uk-UA");
            for (String s : seen) langs.put(s);
            ret.put("languages", langs);
            call.resolve(ret);
        });
    }

    @Override
    protected void handleOnDestroy() {
        http.shutdown();
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
    }
}
