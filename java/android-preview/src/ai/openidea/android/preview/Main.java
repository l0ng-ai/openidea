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
                        case "session_start" -> {
                            String fqcn = req.get("fqcn").getAsString();
                            String method = req.get("method").getAsString();
                            JsonObject cfg = req.has("config") ? req.getAsJsonObject("config") : new JsonObject();
                            int port = readInt(req, "frameStreamPort", 0);
                            boolean autoPump = readBool(req, "autoPump", true);
                            AnimationSupport.EventSink sink = new AnimationSupport.EventSink() {
                                @Override
                                public void onAnimationSubscribed(
                                        AnimationSupport.TrackedAnimation anim, long maxDurationMs) {
                                    JsonObject ev = new JsonObject();
                                    ev.addProperty("event", "animationSubscribed");
                                    ev.add("animation", trackedAnimationJson(anim));
                                    ev.addProperty("maxDurationMs", maxDurationMs);
                                    emitJson(out, ev);
                                }

                                @Override
                                public void onAnimationUnsubscribed(String animationId) {
                                    JsonObject ev = new JsonObject();
                                    ev.addProperty("event", "animationUnsubscribed");
                                    ev.addProperty("animationId", animationId);
                                    emitJson(out, ev);
                                }
                            };
                            InteractiveLoop loop = host.startInteractiveSession(
                                    fqcn,
                                    method,
                                    readNullableInt(cfg, "widthDp"),
                                    readNullableInt(cfg, "heightDp"),
                                    readInt(cfg, "density", 420),
                                    readBool(cfg, "night", false),
                                    readString(cfg, "locale", "en-US"),
                                    readFloat(cfg, "fontScale", 1.0f),
                                    readBool(cfg, "showBackground", true),
                                    readString(cfg, "backgroundColor", null),
                                    readBool(cfg, "showSystemUi", false),
                                    readString(cfg, "device", null),
                                    readString(cfg, "theme", null),
                                    readInt(cfg, "apiLevel", 35),
                                    readString(cfg, "previewWrapperProvider", null),
                                    readString(cfg, "parameterProvider", null),
                                    readInt(cfg, "parameterProviderIndex", 0),
                                    true,
                                    port,
                                    autoPump,
                                    readBool(cfg, "animationClock", false),
                                    sink);
                            emitJson(out, sessionStatusJson(id, loop));
                        }
                        case "touch" -> {
                            InteractiveLoop loop = requireActiveSession(host);
                            String action = readString(req, "action", "down");
                            int x = readInt(req, "x", 0);
                            int y = readInt(req, "y", 0);
                            loop.sendTouch(action, x, y);
                            JsonObject resp = new JsonObject();
                            resp.addProperty("id", id);
                            resp.addProperty("ok", true);
                            emitJson(out, resp);
                        }
                        case "key" -> {
                            InteractiveLoop loop = requireActiveSession(host);
                            String key = readString(req, "key", "BACK");
                            loop.sendKey(key);
                            JsonObject resp = new JsonObject();
                            resp.addProperty("id", id);
                            resp.addProperty("ok", true);
                            emitJson(out, resp);
                        }
                        case "set_clock_time" -> {
                            InteractiveLoop loop = requireActiveSession(host);
                            String animId = readString(req, "animation", null);
                            long timeMs = req.has("timeMs") ? req.get("timeMs").getAsLong() : 0L;
                            FrameStreamServer.FrameSnapshot snap = loop.setClockTime(animId, timeMs);
                            JsonObject resp = sessionStatusJson(id, loop);
                            if (snap != null) {
                                resp.addProperty("frameSeq", snap.seq);
                            }
                            emitJson(out, resp);
                        }
                        case "update_animation_states" -> {
                            InteractiveLoop loop = requireActiveSession(host);
                            String animId = readString(req, "animation", null);
                            String fromState = readString(req, "fromState", null);
                            String toState = readString(req, "toState", null);
                            FrameStreamServer.FrameSnapshot snap = loop.updateAnimationStates(animId, fromState, toState);
                            JsonObject resp = sessionStatusJson(id, loop);
                            if (snap != null) {
                                resp.addProperty("frameSeq", snap.seq);
                            }
                            emitJson(out, resp);
                        }
                        case "session_info" -> {
                            InteractiveLoop loop = requireActiveSession(host);
                            emitJson(out, sessionStatusJson(id, loop));
                        }
                        case "session_stop" -> {
                            host.stopInteractiveSession();
                            JsonObject resp = new JsonObject();
                            resp.addProperty("id", id);
                            resp.addProperty("ok", true);
                            emitJson(out, resp);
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
        Integer tapX = null;
        Integer tapY = null;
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
                case "--tap-x" -> tapX = Integer.valueOf(nextArg(args, ++i, flag));
                case "--tap-y" -> tapY = Integer.valueOf(nextArg(args, ++i, flag));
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
            } else if ("interactive-test".equals(mode)) {
                if (fqcn == null || method == null) {
                    throw new IllegalArgumentException("--fqcn and --method are required for --mode interactive-test");
                }
                runInteractiveTestCli(
                        host, out, outPng, fqcn, method, widthDp, heightDp, density, night, locale, fontScale,
                        showBackground, backgroundColor, showSystemUi, device, theme, apiLevel,
                        previewWrapperProvider, parameterProvider, parameterProviderIndex, tapX, tapY);
                return;
            } else if ("animation-test".equals(mode)) {
                if (fqcn == null || method == null) {
                    throw new IllegalArgumentException("--fqcn and --method are required for --mode animation-test");
                }
                runAnimationTestCli(
                        host, out, outPng, fqcn, method, widthDp, heightDp, density, night, locale, fontScale,
                        showBackground, backgroundColor, showSystemUi, device, theme, apiLevel,
                        previewWrapperProvider, parameterProvider, parameterProviderIndex, tapX, tapY);
                return;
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
        JsonArray views = new JsonArray();
        for (ComposeSession.InspectViewInfo v : outcome.viewInfos) {
            JsonObject item = new JsonObject();
            item.addProperty("name", v.name);
            item.addProperty("fileName", v.fileName);
            item.addProperty("lineNumber", v.lineNumber);
            item.addProperty("packageHash", v.packageHash);
            item.addProperty("left", v.left);
            item.addProperty("top", v.top);
            item.addProperty("right", v.right);
            item.addProperty("bottom", v.bottom);
            item.addProperty("depth", v.depth);
            views.add(item);
        }
        resp.add("viewInfos", views);
        Runtime rt = Runtime.getRuntime();
        long usedMb = (rt.totalMemory() - rt.freeMemory()) / (1024 * 1024);
        resp.addProperty("rssMb", usedMb);
        return resp;
    }

    private static InteractiveLoop requireActiveSession(BridgeHost host) {
        InteractiveLoop loop = host.getActiveSession();
        if (loop == null) {
            throw new IllegalStateException("No active interactive preview session.");
        }
        return loop;
    }

    private static JsonObject trackedAnimationJson(AnimationSupport.TrackedAnimation anim) {
        JsonObject obj = new JsonObject();
        obj.addProperty("id", anim.id);
        obj.addProperty("label", anim.label);
        obj.addProperty("type", anim.type);
        JsonArray states = new JsonArray();
        for (String st : anim.states) {
            states.add(st);
        }
        obj.add("states", states);
        return obj;
    }

    private static JsonObject sessionStatusJson(long id, InteractiveLoop loop) {
        JsonObject resp = new JsonObject();
        resp.addProperty("id", id);
        resp.addProperty("ok", true);
        if (loop.getFrameUrl() != null) {
            resp.addProperty("frameUrl", loop.getFrameUrl());
        }
        if (loop.getStreamUrl() != null) {
            resp.addProperty("streamUrl", loop.getStreamUrl());
        }
        if (loop.getFrameToken() != null) {
            resp.addProperty("frameToken", loop.getFrameToken());
        }
        AnimationSupport anim = loop.getAnimationSupport();
        resp.addProperty("hasClock", anim.hasClock());
        resp.addProperty("maxDurationMs", anim.getMaxDurationMs());
        resp.addProperty("framesRendered", loop.getTotalFramesRendered());
        resp.addProperty("idleEntered", loop.hasEnteredIdle());
        JsonArray arr = new JsonArray();
        for (AnimationSupport.TrackedAnimation a : anim.listAnimations()) {
            arr.add(trackedAnimationJson(a));
        }
        resp.add("animations", arr);
        Runtime rt = Runtime.getRuntime();
        long usedMb = (rt.totalMemory() - rt.freeMemory()) / (1024 * 1024);
        resp.addProperty("rssMb", usedMb);
        return resp;
    }

    private static void runInteractiveTestCli(
            BridgeHost host,
            PrintStream out,
            Path outDir,
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            int density,
            boolean night,
            String locale,
            float fontScale,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            String device,
            String theme,
            int apiLevel,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex,
            Integer tapX,
            Integer tapY) throws Exception {
        java.nio.file.Files.createDirectories(outDir);
        InteractiveLoop loop = host.startInteractiveSession(
                fqcn, method, widthDp, heightDp, density, night, locale, fontScale,
                showBackground, backgroundColor, showSystemUi, device, theme, apiLevel,
                previewWrapperProvider, parameterProvider, parameterProviderIndex,
                false, 0, false, false, null);
        try {
            java.awt.image.BufferedImage before = loop.captureImageSync();
            long beforeHash = InteractiveLoop.computeImageHash(before);
            Path beforePng = outDir.resolve("interactive_before.png");
            javax.imageio.ImageIO.write(before, "PNG", beforePng.toFile());

            int[] target = (tapX != null && tapY != null)
                    ? new int[] { tapX, tapY }
                    : loop.findTapTargetSync(before.getWidth(), before.getHeight());
            loop.sendTouch("down", target[0], target[1]);
            loop.stepFramesSync(2, 16L);
            loop.sendTouch("up", target[0], target[1]);

            java.awt.image.BufferedImage mid = loop.stepFramesSync(6, 33L);
            Path midPng = outDir.resolve("interactive_mid.png");
            javax.imageio.ImageIO.write(mid, "PNG", midPng.toFile());

            java.awt.image.BufferedImage after = loop.stepFramesSync(24, 33L);
            long afterHash = InteractiveLoop.computeImageHash(after);
            Path afterPng = outDir.resolve("interactive_after.png");
            javax.imageio.ImageIO.write(after, "PNG", afterPng.toFile());

            JsonObject resp = sessionStatusJson(1, loop);
            resp.addProperty("mode", "interactive-test");
            resp.addProperty("tapX", target[0]);
            resp.addProperty("tapY", target[1]);
            resp.addProperty("beforePng", beforePng.toAbsolutePath().toString());
            resp.addProperty("midPng", midPng.toAbsolutePath().toString());
            resp.addProperty("afterPng", afterPng.toAbsolutePath().toString());
            resp.addProperty("beforeHash", Long.toUnsignedString(beforeHash, 16));
            resp.addProperty("afterHash", Long.toUnsignedString(afterHash, 16));
            resp.addProperty("pixelsChanged", beforeHash != afterHash);
            emitJson(out, resp);
        } finally {
            host.stopInteractiveSession();
        }
    }

    private static void runAnimationTestCli(
            BridgeHost host,
            PrintStream out,
            Path outDir,
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            int density,
            boolean night,
            String locale,
            float fontScale,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            String device,
            String theme,
            int apiLevel,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex,
            Integer tapX,
            Integer tapY) throws Exception {
        java.nio.file.Files.createDirectories(outDir);
        InteractiveLoop loop = host.startInteractiveSession(
                fqcn, method, widthDp, heightDp, density, night, locale, fontScale,
                showBackground, backgroundColor, showSystemUi, device, theme, apiLevel,
                previewWrapperProvider, parameterProvider, parameterProviderIndex,
                false, 0, false, true, null);
        try {
            java.awt.image.BufferedImage initImg = loop.captureImageSync();
            int[] target = (tapX != null && tapY != null)
                    ? new int[] { tapX, tapY }
                    : loop.findTapTargetSync(initImg.getWidth(), initImg.getHeight());
            // Trigger a state change so animateColorAsState transitions between two distinct states.
            loop.sendTouch("down", target[0], target[1]);
            loop.stepFramesSync(1, 16L);
            loop.sendTouch("up", target[0], target[1]);

            // Drive the tracked animate*AsState animation from A to B via the tooling clock's
            // updateFromAndToStates so scrubbing produces distinct frames even without a drag.
            AnimationSupport animSupport = loop.getAnimationSupport();
            java.util.List<AnimationSupport.TrackedAnimation> trackedAnimations = animSupport.listAnimations();
            if (!trackedAnimations.isEmpty()) {
                AnimationSupport.TrackedAnimation first = trackedAnimations.get(0);
                Object[] pair = animSupport.contrastingStatePair(first.id);
                if (pair != null) {
                    loop.updateAnimationStates(first.id, pair[0], pair[1]);
                }
            }

            long maxMs = animSupport.getMaxDurationMs();
            if (maxMs <= 0L) {
                maxMs = 300L;
            }
            loop.setClockTime(null, 0L);
            java.awt.image.BufferedImage startImg = loop.captureImageSync();
            long startHash = InteractiveLoop.computeImageHash(startImg);
            Path startPng = outDir.resolve("anim_start.png");
            javax.imageio.ImageIO.write(startImg, "PNG", startPng.toFile());

            loop.setClockTime(null, maxMs / 2L);
            java.awt.image.BufferedImage midImg = loop.captureImageSync();
            long midHash = InteractiveLoop.computeImageHash(midImg);
            Path midPng = outDir.resolve("anim_mid.png");
            javax.imageio.ImageIO.write(midImg, "PNG", midPng.toFile());

            loop.setClockTime(null, maxMs);
            java.awt.image.BufferedImage endImg = loop.captureImageSync();
            long endHash = InteractiveLoop.computeImageHash(endImg);
            Path endPng = outDir.resolve("anim_end.png");
            javax.imageio.ImageIO.write(endImg, "PNG", endPng.toFile());

            JsonObject resp = sessionStatusJson(1, loop);
            resp.addProperty("mode", "animation-test");
            resp.addProperty("startPng", startPng.toAbsolutePath().toString());
            resp.addProperty("midPng", midPng.toAbsolutePath().toString());
            resp.addProperty("endPng", endPng.toAbsolutePath().toString());
            resp.addProperty("startHash", Long.toUnsignedString(startHash, 16));
            resp.addProperty("midHash", Long.toUnsignedString(midHash, 16));
            resp.addProperty("endHash", Long.toUnsignedString(endHash, 16));
            resp.addProperty("allFramesDistinct", startHash != midHash && midHash != endHash && startHash != endHash);
            emitJson(out, resp);
        } finally {
            host.stopInteractiveSession();
        }
    }

    private static void emitError(PrintStream out, long id, String message) {
        JsonObject resp = new JsonObject();
        resp.addProperty("id", id);
        resp.addProperty("ok", false);
        resp.addProperty("error", message);
        emitJson(out, resp);
    }

    private static synchronized void emitJson(PrintStream out, JsonObject obj) {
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
