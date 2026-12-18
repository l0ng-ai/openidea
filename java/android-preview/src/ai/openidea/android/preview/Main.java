package ai.openidea.android.preview;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * OpenIDEA Android preview host entry point.
 *
 * Modes:
 * 1. NDJSON worker (default / --worker): redirects System.out to stderr and speaks UTF-8 NDJSON on real stdout.
 * 2. Direct CLI PoC (--mode xml | --mode compose): single-shot render for command-line verification.
 */
public final class Main {
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().create();

    public static void main(String[] args) throws Exception {
        PrintStream protocolOut = System.out;
        System.setOut(System.err);

        if (args.length > 0 && !args[0].equals("--worker")) {
            runCli(args, protocolOut);
            return;
        }
        runWorkerLoop(protocolOut);
    }

    private static void runWorkerLoop(PrintStream out) throws Exception {
        BridgeHost host = new BridgeHost();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String trimmed = line.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                long id = -1;
                try {
                    JsonObject req = JsonParser.parseString(trimmed).getAsJsonObject();
                    if (req.has("id")) {
                        id = req.get("id").getAsLong();
                    }
                    String op = req.get("op").getAsString();
                    switch (op) {
                        case "configure" -> {
                            Path engineDir = Path.of(req.get("engineDir").getAsString());
                            List<Path> resDirs = readPaths(req, "resDirs");
                            List<Path> aarResDirs = readPaths(req, "aarResDirs");
                            List<Path> assetDirs = readPaths(req, "assetDirs");
                            List<Path> cp = readPaths(req, "classpath");
                            String appId = readString(req, "applicationId", "com.example.preview");
                            host.configure(engineDir, resDirs, aarResDirs, assetDirs, cp, appId);
                            JsonObject resp = new JsonObject();
                            resp.addProperty("id", id);
                            resp.addProperty("ok", true);
                            emitJson(out, resp);
                        }
                        case "render_xml" -> {
                            Path filePath = Path.of(req.get("filePath").getAsString());
                            Path outPng = Path.of(req.get("outPng").getAsString());
                            JsonObject cfg = req.has("config") ? req.getAsJsonObject("config") : new JsonObject();
                            BridgeHost.RenderOutcome outcome = host.renderXml(
                                    filePath,
                                    outPng,
                                    readInt(cfg, "widthPx", 1080),
                                    readInt(cfg, "heightPx", 2400),
                                    readInt(cfg, "density", 420),
                                    readBool(cfg, "night", false),
                                    readString(cfg, "locale", "en-US"),
                                    readString(cfg, "theme", "@android:style/Theme.Material.Light"),
                                    readInt(cfg, "apiLevel", 35));
                            emitJson(out, outcomeJson(id, outcome));
                        }
                        case "list_compose_previews" -> {
                            List<Path> classDirs = readPaths(req, "classDirs");
                            List<Path> extraCp = readPaths(req, "classpath");
                            String sourceFileStr = readString(req, "sourceFile", null);
                            Path sourceFile = (sourceFileStr != null && !sourceFileStr.isBlank())
                                    ? Path.of(sourceFileStr)
                                    : null;
                            String expectedPackage = readString(req, "expectedPackage", null);
                            List<PreviewClassScanner.DiscoveredPreview> previews =
                                    host.listComposePreviews(classDirs, extraCp, sourceFile, expectedPackage);
                            emitJson(out, previewsJson(id, previews));
                        }
                        case "render_compose" -> {
                            String fqcn = req.get("fqcn").getAsString();
                            String method = req.get("method").getAsString();
                            Path outPng = Path.of(req.get("outPng").getAsString());
                            JsonObject cfg = req.has("config") ? req.getAsJsonObject("config") : new JsonObject();
                            BridgeHost.RenderOutcome outcome = host.renderCompose(
                                    fqcn,
                                    method,
                                    outPng,
                                    readNullableInt(cfg, "widthDp"),
                                    readNullableInt(cfg, "heightDp"),
                                    readInt(cfg, "density", 420),
                                    readBool(cfg, "night", false),
                                    readString(cfg, "locale", "en-US"),
                                    readFloat(cfg, "fontScale", 1.0f),
                                    readBool(cfg, "showBackground", true),
                                    readString(cfg, "backgroundColor", null),
                                    readBool(cfg, "showSystemUi", false),
                                    readInt(cfg, "wallpaper", -1),
                                    readString(cfg, "device", null),
                                    readString(cfg, "theme", null),
                                    readInt(cfg, "apiLevel", 35),
                                    readString(cfg, "previewWrapperProvider", null),
                                    readString(cfg, "parameterProvider", null),
                                    readInt(cfg, "parameterProviderIndex", 0));
                            emitJson(out, outcomeJson(id, outcome));
                        }
                        case "shutdown" -> {
                            host.dispose();
                            JsonObject resp = new JsonObject();
                            resp.addProperty("id", id);
                            resp.addProperty("ok", true);
                            emitJson(out, resp);
                            return;
                        }
                        default -> emitError(out, id, "Unknown op: " + op);
                    }
                } catch (Throwable t) {
                    t.printStackTrace(System.err);
                    emitError(out, id, t.toString());
                }
            }
        } finally {
            host.dispose();
        }
    }

    private static void runCli(String[] args, PrintStream out) throws Exception {
        String mode = null;
        Path engineDir = null;
        Path layout = null;
        Path outPng = null;
        String fqcn = null;
        String method = null;
        String theme = null;
        String locale = "en-US";
        String appId = "com.example.preview";
        int widthPx = 1080;
        int heightPx = 2400;
        Integer widthDp = null;
        Integer heightDp = null;
        int density = 420;
        int apiLevel = 35;
        boolean night = false;
        boolean showBackground = true;
        boolean showSystemUi = false;
        int wallpaper = -1;
        String device = null;
        String backgroundColor = null;
        String previewWrapperProvider = null;
        String parameterProvider = null;
        int parameterProviderIndex = 0;
        Path sourceFile = null;
        String expectedPackage = null;
        float fontScale = 1.0f;
        List<Path> classDirs = new ArrayList<>();
        List<Path> resDirs = new ArrayList<>();
        List<Path> aarResDirs = new ArrayList<>();
        List<Path> assetDirs = new ArrayList<>();
        List<Path> classpath = new ArrayList<>();

        for (int i = 0; i < args.length; i++) {
            String flag = args[i];
            switch (flag) {
                case "--mode" -> mode = nextArg(args, ++i, flag);
                case "--engine-dir" -> engineDir = Path.of(nextArg(args, ++i, flag));
                case "--layout" -> layout = Path.of(nextArg(args, ++i, flag));
                case "--out" -> outPng = Path.of(nextArg(args, ++i, flag));
                case "--fqcn" -> fqcn = nextArg(args, ++i, flag);
                case "--method" -> method = nextArg(args, ++i, flag);
                case "--theme" -> theme = nextArg(args, ++i, flag);
                case "--locale" -> locale = nextArg(args, ++i, flag);
                case "--app-id" -> appId = nextArg(args, ++i, flag);
                case "--width-px" -> widthPx = Integer.parseInt(nextArg(args, ++i, flag));
                case "--height-px" -> heightPx = Integer.parseInt(nextArg(args, ++i, flag));
                case "--width-dp" -> widthDp = Integer.valueOf(nextArg(args, ++i, flag));
                case "--height-dp" -> heightDp = Integer.valueOf(nextArg(args, ++i, flag));
                case "--density" -> density = Integer.parseInt(nextArg(args, ++i, flag));
                case "--api-level" -> apiLevel = Integer.parseInt(nextArg(args, ++i, flag));
                case "--night" -> night = Boolean.parseBoolean(nextArg(args, ++i, flag));
                case "--show-background" -> showBackground = Boolean.parseBoolean(nextArg(args, ++i, flag));
                case "--show-system-ui" -> showSystemUi = Boolean.parseBoolean(nextArg(args, ++i, flag));
                case "--wallpaper" -> wallpaper = Integer.parseInt(nextArg(args, ++i, flag));
                case "--device" -> device = nextArg(args, ++i, flag);
                case "--background-color" -> backgroundColor = nextArg(args, ++i, flag);
                case "--preview-wrapper" -> previewWrapperProvider = nextArg(args, ++i, flag);
                case "--parameter-provider" -> parameterProvider = nextArg(args, ++i, flag);
                case "--parameter-index" -> parameterProviderIndex = Integer.parseInt(nextArg(args, ++i, flag));
                case "--font-scale" -> fontScale = Float.parseFloat(nextArg(args, ++i, flag));
                case "--class-dir" -> classDirs.add(Path.of(nextArg(args, ++i, flag)));
                case "--source-file" -> sourceFile = Path.of(nextArg(args, ++i, flag));
                case "--expected-package" -> expectedPackage = nextArg(args, ++i, flag);
                case "--res-dir" -> resDirs.add(Path.of(nextArg(args, ++i, flag)));
                case "--aar-res-dir" -> aarResDirs.add(Path.of(nextArg(args, ++i, flag)));
                case "--asset-dir" -> assetDirs.add(Path.of(nextArg(args, ++i, flag)));
                case "--classpath" -> {
                    for (String item : nextArg(args, ++i, flag).split(java.util.regex.Pattern.quote(File.pathSeparator))) {
                        if (!item.isBlank()) {
                            classpath.add(Path.of(item.trim()));
                        }
                    }
                }
                case "--classpath-file" -> {
                    Path cpFile = Path.of(nextArg(args, ++i, flag));
                    for (String l : java.nio.file.Files.readAllLines(cpFile, StandardCharsets.UTF_8)) {
                        if (!l.isBlank()) {
                            classpath.add(Path.of(l.trim()));
                        }
                    }
                }
                case "--aar-res-file" -> {
                    Path f = Path.of(nextArg(args, ++i, flag));
                    for (String l : java.nio.file.Files.readAllLines(f, StandardCharsets.UTF_8)) {
                        if (!l.isBlank()) {
                            aarResDirs.add(Path.of(l.trim()));
                        }
                    }
                }
                default -> throw new IllegalArgumentException("Unknown argument: " + flag);
            }
        }

        if ("list-previews".equals(mode)) {
            List<PreviewClassScanner.DiscoveredPreview> previews =
                    PreviewClassScanner.scan(classDirs, classpath, sourceFile, expectedPackage);
            emitJson(out, previewsJson(1, previews));
            return;
        }
        if (mode == null || engineDir == null || outPng == null) {
            throw new IllegalArgumentException(
                    "Required flags: --mode <xml|compose|list-previews> --engine-dir <dir> --out <png>");
        }

        BridgeHost host = new BridgeHost();
        try {
            host.configure(engineDir, resDirs, aarResDirs, assetDirs, classpath, appId);
            BridgeHost.RenderOutcome outcome;
            if ("xml".equals(mode)) {
                if (layout == null) {
                    throw new IllegalArgumentException("--layout is required for --mode xml");
                }
                String effectiveTheme = theme != null ? theme : "@android:style/Theme.Material.Light";
                outcome = host.renderXml(layout, outPng, widthPx, heightPx, density, night, locale, effectiveTheme, apiLevel);
            } else if ("compose".equals(mode)) {
                if (fqcn == null || method == null) {
                    throw new IllegalArgumentException("--fqcn and --method are required for --mode compose");
                }
                outcome = host.renderCompose(
                        fqcn,
                        method,
                        outPng,
                        widthDp,
                        heightDp,
                        density,
                        night,
                        locale,
                        fontScale,
                        showBackground,
                        backgroundColor,
                        showSystemUi,
                        wallpaper,
                        device,
                        theme,
                        apiLevel,
                        previewWrapperProvider,
                        parameterProvider,
                        parameterProviderIndex);
            } else {
                throw new IllegalArgumentException("Unsupported mode: " + mode);
            }
            emitJson(out, outcomeJson(1, outcome));
        } finally {
            host.dispose();
        }
    }

    private static String nextArg(String[] args, int index, String flag) {
        if (index >= args.length) {
            throw new IllegalArgumentException("Missing value for " + flag);
        }
        return args[index];
    }

    private static JsonObject previewsJson(long id, List<PreviewClassScanner.DiscoveredPreview> previews) {
        JsonObject resp = new JsonObject();
        resp.addProperty("id", id);
        resp.addProperty("ok", true);
        JsonArray arr = new JsonArray();
        for (PreviewClassScanner.DiscoveredPreview p : previews) {
            JsonObject item = new JsonObject();
            item.addProperty("id", p.id);
            item.addProperty("fqcn", p.fqcn);
            item.addProperty("method", p.method);
            item.addProperty("displayName", p.displayName);
            item.addProperty("name", p.spec.name);
            item.addProperty("group", p.spec.group);
            item.addProperty("apiLevel", p.spec.apiLevel);
            if (p.spec.widthDp != null) {
                item.addProperty("widthDp", p.spec.widthDp);
            }
            if (p.spec.heightDp != null) {
                item.addProperty("heightDp", p.spec.heightDp);
            }
            item.addProperty("locale", p.spec.locale);
            item.addProperty("fontScale", p.spec.fontScale);
            item.addProperty("showSystemUi", p.spec.showSystemUi);
            item.addProperty("showBackground", p.spec.showBackground);
            if (p.spec.backgroundColor != null) {
                item.addProperty("backgroundColor", p.spec.backgroundColor);
            }
            item.addProperty("uiMode", p.spec.uiMode);
            item.addProperty("night", p.spec.night);
            item.addProperty("device", p.spec.device);
            item.addProperty("wallpaper", p.spec.wallpaper);
            if (p.previewWrapperProvider != null) {
                item.addProperty("previewWrapperProvider", p.previewWrapperProvider);
            }
            if (p.parameterProvider != null) {
                item.addProperty("parameterProvider", p.parameterProvider);
            }
            if (p.parameterLimit != null) {
                item.addProperty("parameterLimit", p.parameterLimit);
            }
            item.addProperty("parameterCount", p.parameterCount);
            if (p.sourceFile != null) {
                item.addProperty("sourceFile", p.sourceFile);
            }
            item.addProperty("lineNumber", p.lineNumber);
            arr.add(item);
        }
        resp.add("previews", arr);
        return resp;
    }

    private static JsonObject outcomeJson(long id, BridgeHost.RenderOutcome outcome) {
        JsonObject resp = new JsonObject();
        resp.addProperty("id", id);
        resp.addProperty("ok", true);
        resp.addProperty("pngPath", outcome.pngPath.toString());
        resp.addProperty("width", outcome.width);
        resp.addProperty("height", outcome.height);
        resp.addProperty("filteredStubCount", outcome.filteredStubCount);
        JsonArray diags = new JsonArray();
        for (Diagnostic d : outcome.diagnostics) {
            JsonObject item = new JsonObject();
            item.addProperty("level", d.level);
            item.addProperty("code", d.code);
            item.addProperty("message", d.message);
            diags.add(item);
        }
        resp.add("diagnostics", diags);
        Runtime rt = Runtime.getRuntime();
        long usedMb = (rt.totalMemory() - rt.freeMemory()) / (1024 * 1024);
        resp.addProperty("rssMb", usedMb);
        return resp;
    }

    private static void emitError(PrintStream out, long id, String message) {
        JsonObject resp = new JsonObject();
        resp.addProperty("id", id);
        resp.addProperty("ok", false);
        resp.addProperty("error", message);
        emitJson(out, resp);
    }

    private static void emitJson(PrintStream out, JsonObject obj) {
        out.println(GSON.toJson(obj));
        out.flush();
    }

    private static List<Path> readPaths(JsonObject obj, String key) {
        List<Path> out = new ArrayList<>();
        if (!obj.has(key) || obj.get(key).isJsonNull()) {
            return out;
        }
        for (JsonElement el : obj.getAsJsonArray(key)) {
            if (!el.isJsonNull()) {
                String s = el.getAsString();
                if (!s.isBlank()) {
                    out.add(Path.of(s));
                }
            }
        }
        return out;
    }

    private static String readString(JsonObject obj, String key, String fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : fallback;
    }

    private static int readInt(JsonObject obj, String key, int fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsInt() : fallback;
    }

    private static Integer readNullableInt(JsonObject obj, String key) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsInt() : null;
    }

    private static float readFloat(JsonObject obj, String key, float fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsFloat() : fallback;
    }

    private static boolean readBool(JsonObject obj, String key, boolean fallback) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsBoolean() : fallback;
    }
}
