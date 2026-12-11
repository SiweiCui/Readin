package com.readin.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 壳：一个 WebView + 一个本地资源服务器。
 *
 * 页面不走 file://，而是从 https://appassets.androidplatform.net/ 提供——这个域名是
 * Android 专门留给「本地资源」的保留域名，永远不会真的联网，但能让页面处在安全上下文里，
 * Worker / fetch / IndexedDB 都能正常工作。PDF 也走同一个入口流式读进来，不做 base64。
 */
public class MainActivity extends Activity {

    private static final String TAG = "Readin";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String BASE = "https://" + HOST + "/";
    private static final int REQ_PICK = 1001;
    private static final int REQ_SAVE = 1002;
    private static final int REQ_NOTES = 1003;
    private static final int REQ_SOURCE = 1004;
    private static final int MAX_NOTES_BYTES = 4 * 1024 * 1024;

    private WebView web;
    private Uri pdfUri;
    private String pdfName = "book.pdf";
    private String pendingName;
    // 导出：等用户选完「另存为」的位置再写出去。桥在别的线程上跑，所以要 volatile
    private volatile String pendingSave;
    private volatile String pendingSaveName;
    // 导入：选中的批注文件读进内存，等 JS 同步来取
    private volatile String pendingNotes;
    // 补选原 PDF：记住是哪本书要的，选完把 /__pdf__ 指过去，由页面自己读
    private volatile String sourceBookId;
    private boolean pageReady = false;
    private boolean inReader = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        WebView.setWebContentsDebuggingEnabled(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serve(request.getUrl());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                if (pendingName != null) {
                    String n = pendingName;
                    pendingName = null;
                    callJs("window.onPdfPicked && window.onPdfPicked(" + jsString(n) + ")");
                }
            }
        });

        // 没有 WebChromeClient 的话 confirm()/alert() 会被静默吞掉
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setNegativeButton("取消", (d, w) -> result.cancel())
                        .setPositiveButton("确定", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("确定", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.confirm())
                        .show();
                return true;
            }
        });

        web.addJavascriptInterface(new Bridge(this), "Android");
        web.loadUrl(BASE + "index.html");
        handleIntent(getIntent());
    }

    // ------------------------------------------------------------ 本地资源
    private WebResourceResponse serve(Uri u) {
        if (u == null || !HOST.equals(u.getHost())) return null;
        String path = u.getPath();
        if (path == null) return null;

        if (path.equals("/__pdf__")) {
            if (pdfUri == null) return null;
            try {
                InputStream is = getContentResolver().openInputStream(pdfUri);
                if (is == null) return null;
                return new WebResourceResponse("application/pdf", null, is);
            } catch (Exception e) {
                Log.w(TAG, "open pdf failed", e);
                return null;
            }
        }

        if (path.equals("/")) path = "/index.html";
        String asset = "web" + path;
        try {
            InputStream is = getAssets().open(asset);
            return new WebResourceResponse(mime(asset), "UTF-8", is);
        } catch (IOException e) {
            Log.w(TAG, "asset not found: " + asset);
            return null;
        }
    }

    private static String mime(String name) {
        String n = name.toLowerCase(Locale.US);
        if (n.endsWith(".html")) return "text/html";
        if (n.endsWith(".js") || n.endsWith(".mjs")) return "text/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".ttf")) return "font/ttf";
        if (n.endsWith(".pdf")) return "application/pdf";
        return "application/octet-stream";
    }

    // ------------------------------------------------------------ JS 桥
    // 注意：必须是 public 的类，否则 WebView 反射调用会 IllegalAccessException
    public static class Bridge {
        private final MainActivity act;

        Bridge(MainActivity a) {
            act = a;
        }

        @JavascriptInterface
        public void pickPdf() {
            act.runOnUiThread(act::pick);
        }

        /** 导出批注：内容先存着，等用户在系统「另存为」里选完位置再写出去 */
        @JavascriptInterface
        public void saveFile(String name, String content) {
            if (act.pendingSave != null) return; // 一次只存一份，免得第二次点把第一次的内容盖掉
            if (content == null) return;
            act.pendingSaveName = name;
            act.pendingSave = content;
            act.runOnUiThread(act::createDoc);
        }

        @JavascriptInterface
        public void pickNotes() {
            act.runOnUiThread(act::pickNotesDoc);
        }

        /** 补选老书的原 PDF（不重新导入）：选完以后页面从 /__pdf__ 读 */
        @JavascriptInterface
        public void pickSource(String bookId) {
            if (bookId == null) return;
            act.sourceBookId = bookId;
            act.runOnUiThread(act::pickSourceDoc);
        }

        /** 用系统浏览器打开 Google 的授权页；WebView 里直接跳会把应用自己导航走 */
        @JavascriptInterface
        public void openUrl(String url) {
            if (url == null) return;
            final Uri u;
            try {
                u = Uri.parse(url);
            } catch (Exception e) {
                return;
            }
            if (!"https".equalsIgnoreCase(u.getScheme())) return;
            act.runOnUiThread(() -> {
                try {
                    act.startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception e) {
                    Toast.makeText(act, "没有找到浏览器", Toast.LENGTH_SHORT).show();
                }
            });
        }

        /** 导入批注：取走选中的文件内容，取完即清。同步取值，大内容不用塞进 evaluateJavascript */
        @JavascriptInterface
        public String takeNotes() {
            String s = act.pendingNotes;
            act.pendingNotes = null;
            return s == null ? "" : s;
        }

        @JavascriptInterface
        public void setInReader(boolean v) {
            act.inReader = v;
        }

        @JavascriptInterface
        public void toast(String msg) {
            act.runOnUiThread(() -> Toast.makeText(act, msg, Toast.LENGTH_SHORT).show());
        }
    }

    private void callJs(String js) {
        runOnUiThread(() -> web.evaluateJavascript(js, null));
    }

    private static String jsString(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                default:
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) {
                        b.append(String.format(Locale.US, "\\u%04x", (int) c));
                    } else if (Character.isHighSurrogate(c) && (i + 1 >= s.length() || !Character.isLowSurrogate(s.charAt(i + 1)))) {
                        b.append(String.format(Locale.US, "\\u%04x", (int) c)); // 孤立的代理项
                    } else if (Character.isLowSurrogate(c) && (i == 0 || !Character.isHighSurrogate(s.charAt(i - 1)))) {
                        b.append(String.format(Locale.US, "\\u%04x", (int) c));
                    } else {
                        b.append(c);
                    }
            }
        }
        return b.append('"').toString();
    }

    // ------------------------------------------------------------ 选文件
    private void pick() {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/pdf");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(i, REQ_PICK);
        } catch (Exception e) {
            Toast.makeText(this, "没有找到文件管理器", Toast.LENGTH_SHORT).show();
        }
    }

    // ------------------------------------------------------------ 批注的导出 / 导入
    private void createDoc() {
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/json");
        i.putExtra(Intent.EXTRA_TITLE, safeName(pendingSaveName));
        try {
            startActivityForResult(i, REQ_SAVE);
        } catch (Exception e) {
            pendingSave = null;
            Toast.makeText(this, "没有找到文件管理器", Toast.LENGTH_SHORT).show();
            callJs("window.onNotesSaved && window.onNotesSaved(false)");
        }
    }

    private void pickNotesDoc() {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        // 只给 application/json 的话，不少国产 ROM 的文件管理器会灰掉、列表是空的；
        // 反正 JS 那边要校验 format，读进来再认
        i.setType("*/*");
        i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/json", "text/plain", "application/octet-stream"});
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(i, REQ_NOTES);
        } catch (Exception e) {
            Toast.makeText(this, "没有找到文件管理器", Toast.LENGTH_SHORT).show();
            callJs("window.onNotesPickFailed && window.onNotesPickFailed()");
        }
    }

    private void pickSourceDoc() {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/pdf");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(i, REQ_SOURCE);
        } catch (Exception e) {
            sourceBookId = null;
            Toast.makeText(this, "没有找到文件管理器", Toast.LENGTH_SHORT).show();
            callJs("window.onSourcePickFailed && window.onSourcePickFailed()");
        }
    }

    private static String safeName(String n) {
        if (n == null || n.trim().isEmpty()) return "notes.json";
        return n.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]+", "_");
    }

    private void saveResult(int resultCode, Intent data) {
        String body = pendingSave;
        pendingSave = null;
        pendingSaveName = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null || body == null) {
            Toast.makeText(this, "没有保存", Toast.LENGTH_SHORT).show();
            return;
        }
        Uri u = data.getData();
        boolean ok = false;
        OutputStream os = null;
        try {
            // "wt"：默认的 "w" 在不少 provider 上不截断，文件变短时会留下旧内容的尾巴，JSON 直接坏掉
            os = getContentResolver().openOutputStream(u, "wt");
            if (os != null) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
                os.flush();
                ok = true;
            }
        } catch (Exception e) {
            Log.w(TAG, "save notes failed", e);
        } finally {
            if (os != null) {
                try {
                    os.close();
                } catch (IOException ignored) {
                }
            }
        }
        if (!ok) {
            Toast.makeText(this, "导出失败", Toast.LENGTH_SHORT).show();
            callJs("window.onNotesSaved && window.onNotesSaved(false)");
            return;
        }
        callJs("window.onNotesSaved && window.onNotesSaved(true," + jsString(displayName(u)) + ")");
    }

    private void notesResult(int resultCode, Intent data) {
        if (resultCode != RESULT_OK || data == null || data.getData() == null) {
            callJs("window.onNotesPickFailed && window.onNotesPickFailed()");
            return;
        }
        Uri u = data.getData();
        String body = null;
        InputStream is = null;
        try {
            is = getContentResolver().openInputStream(u);
            if (is != null) body = readAll(is, MAX_NOTES_BYTES);
        } catch (Exception e) {
            Log.w(TAG, "read notes failed", e);
        } finally {
            if (is != null) {
                try {
                    is.close();
                } catch (IOException ignored) {
                }
            }
        }
        if (body == null) {
            Toast.makeText(this, "这个文件读不出来（可能太大）", Toast.LENGTH_SHORT).show();
            callJs("window.onNotesPickFailed && window.onNotesPickFailed()");
            return;
        }
        pendingNotes = body;
        callJs("window.onNotesPicked && window.onNotesPicked(" + jsString(displayName(u)) + ")");
    }

    /** 整个文件读进内存；超过 max 字节就返回 null */
    private static String readAll(InputStream is, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = is.read(buf)) > 0) {
            total += n;
            if (total > max) return null;
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /** 补选原 PDF 的结果：不导入，只把 /__pdf__ 指向它并告诉页面是哪本书 */
    private void sourceResult(int resultCode, Intent data) {
        String bookId = sourceBookId;
        sourceBookId = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null || bookId == null) {
            callJs("window.onSourcePickFailed && window.onSourcePickFailed()");
            return;
        }
        pdfUri = data.getData();
        try {
            getContentResolver().takePersistableUriPermission(pdfUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception e) {
            Log.w(TAG, "persist source permission failed", e);
        }
        pdfName = displayName(pdfUri);
        callJs("window.onSourcePicked && window.onSourcePicked(" + jsString(bookId) + "," + jsString(pdfName) + ")");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SAVE) {
            saveResult(resultCode, data);
            return;
        }
        if (requestCode == REQ_NOTES) {
            notesResult(resultCode, data);
            return;
        }
        if (requestCode == REQ_SOURCE) {
            sourceResult(resultCode, data);
            return;
        }
        if (requestCode != REQ_PICK) return;
        if (resultCode == RESULT_OK && data != null && data.getData() != null) {
            pdfUri = data.getData();
            try {
                getContentResolver().takePersistableUriPermission(pdfUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception e) {
                Log.w(TAG, "persist permission failed", e);
            }
            pdfName = displayName(pdfUri);
            if (pageReady) callJs("window.onPdfPicked && window.onPdfPicked(" + jsString(pdfName) + ")");
            else pendingName = pdfName;
        } else {
            callJs("window.onPdfPickFailed && window.onPdfPickFailed()");
        }
    }

    private String displayName(Uri u) {
        String name = null;
        Cursor c = null;
        try {
            c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null && c.moveToFirst()) name = c.getString(0);
        } catch (Exception e) {
            Log.w(TAG, "query name failed", e);
        } finally {
            if (c != null) c.close();
        }
        if (name == null || name.isEmpty()) {
            name = u.getLastPathSegment();
            if (name == null) name = "book.pdf";
        }
        return name;
    }

    // ------------------------------------------------------------ 外部打开
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        Uri u = null;
        if (Intent.ACTION_VIEW.equals(action)) {
            u = intent.getData();
        } else if (Intent.ACTION_SEND.equals(action)) {
            u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        }
        if (u == null) return;
        pdfUri = u;
        pdfName = displayName(u);
        if (pageReady) callJs("window.onPdfPicked && window.onPdfPicked(" + jsString(pdfName) + ")");
        else pendingName = pdfName;
    }

    // ------------------------------------------------------------ 返回键
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (!pageReady) {
            super.onBackPressed();
            return;
        }
        web.evaluateJavascript(
                "(function(){try{return window.appBack && window.appBack()?1:0}catch(e){return 0}})()",
                value -> {
                    if (!"1".equals(value)) {
                        finish();
                    }
                });
    }

    @Override
    protected void onPause() {
        super.onPause();
        web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
