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

import java.io.IOException;
import java.io.InputStream;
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

    private WebView web;
    private Uri pdfUri;
    private String pdfName = "book.pdf";
    private String pendingName;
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
                    if (c < 0x20) b.append(String.format(Locale.US, "\\u%04x", (int) c));
                    else b.append(c);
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

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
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
