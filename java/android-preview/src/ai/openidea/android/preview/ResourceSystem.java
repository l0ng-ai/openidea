package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.ResourceNamespace;
import com.android.ide.common.rendering.api.ResourceReference;
import com.android.ide.common.resources.AbstractResourceRepository;
import com.android.ide.common.resources.MergingException;
import com.android.ide.common.resources.ResourceItem;
import com.android.ide.common.resources.ResourceMerger;
import com.android.ide.common.resources.ResourceRepositories;
import com.android.ide.common.resources.ResourceRepositoryUtil;
import com.android.ide.common.resources.ResourceResolver;
import com.android.ide.common.resources.ResourceSet;
import com.android.ide.common.resources.ResourceTable;
import com.android.ide.common.resources.ResourceValueMap;
import com.android.ide.common.resources.ResourceVisitor;
import com.android.ide.common.resources.SingleNamespaceResourceRepository;
import com.android.ide.common.resources.configuration.DensityQualifier;
import com.android.ide.common.resources.configuration.FolderConfiguration;
import com.android.ide.common.resources.configuration.LayoutDirectionQualifier;
import com.android.ide.common.resources.configuration.LocaleQualifier;
import com.android.ide.common.resources.configuration.NightModeQualifier;
import com.android.ide.common.resources.configuration.ScreenHeightQualifier;
import com.android.ide.common.resources.configuration.ScreenOrientationQualifier;
import com.android.ide.common.resources.configuration.ScreenRatioQualifier;
import com.android.ide.common.resources.configuration.ScreenRoundQualifier;
import com.android.ide.common.resources.configuration.ScreenSizeQualifier;
import com.android.ide.common.resources.configuration.ScreenWidthQualifier;
import com.android.ide.common.resources.configuration.SmallestScreenWidthQualifier;
import com.android.ide.common.resources.configuration.VersionQualifier;
import com.android.resources.Density;
import com.android.resources.LayoutDirection;
import com.android.resources.NightMode;
import com.android.resources.ResourceType;
import com.android.resources.ScreenOrientation;
import com.android.resources.ScreenRatio;
import com.android.resources.ScreenRound;
import com.android.resources.ScreenSize;
import com.android.utils.ILogger;
import com.android.utils.NullLogger;
import com.google.common.collect.ImmutableList;
import com.google.common.collect.ListMultimap;
import com.google.common.collect.Table;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Collection;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Pure sdk-common resource repository stack (zero aapt2):
 * 1. Framework resources unpacked from layoutlib-resources-17.1.1.jar (ResourceNamespace.ANDROID).
 * 2. External AAR res/ directories + project source res/ directories (ResourceNamespace.RES_AUTO).
 * 3. Extracts attrs*.xml enum/flag integer tables for Bridge.init().
 */
public final class ResourceSystem {
    private static final ILogger LOGGER = NullLogger.getLogger();

    private final Path frameworkResDir;
    /** Parsed framework tables per language; bounded so switching locales cannot grow it forever. */
    private static final int FRAMEWORK_CACHE_LIMIT = 2;
    private final Map<String, ResourceTable> frameworkCacheByLang = new java.util.LinkedHashMap<>(4, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, ResourceTable> eldest) {
            return size() > FRAMEWORK_CACHE_LIMIT;
        }
    };
    /** Parsed merged AAR + project resources of one locale, as the files were at {@code fingerprint}. */
    private record ProjectResources(String fingerprint, ResourceTable table) {}

    /** By locale and resource folders. */
    private static final int PROJECT_CACHE_LIMIT = 2;
    private final Map<List<Object>, ProjectResources> projectCacheByKey = new java.util.LinkedHashMap<>(4, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<List<Object>, ProjectResources> eldest) {
            return size() > PROJECT_CACHE_LIMIT;
        }
    };
    private Map<String, Map<String, Integer>> enumValueMap;

    public ResourceSystem(Path frameworkResJar, Path unpackRoot) throws IOException {
        this.frameworkResDir = ensureFrameworkUnpacked(frameworkResJar, unpackRoot);
    }

    public Path getFrameworkResDir() {
        return frameworkResDir;
    }

    private static final Set<String> IGNORED_FRAMEWORK_TAGS = Set.of(
            "java-symbol",
            "public",
            "public-group",
            "staging-public-group",
            "staging-public-group-final",
            "eat-comment",
            "skip");

    private static Path ensureFrameworkUnpacked(Path jarPath, Path unpackRoot) throws IOException {
        Path resRoot = unpackRoot.resolve("res");
        Path marker = unpackRoot.resolve(".framework-res.fingerprint");
        String fingerprint = "v2:" + jarPath.getFileName().toString() + ":" + Files.size(jarPath) + ":"
                + Files.getLastModifiedTime(jarPath).toMillis();
        if (Files.isDirectory(resRoot) && Files.isRegularFile(marker)) {
            String existing = Files.readString(marker, StandardCharsets.UTF_8).trim();
            if (existing.equals(fingerprint)) {
                return resRoot;
            }
        }
        Files.createDirectories(unpackRoot);
        System.err.println("[preview] Unpacking framework resources from " + jarPath + " -> " + unpackRoot);
        DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
        dbf.setNamespaceAware(true);
        javax.xml.transform.TransformerFactory tf = javax.xml.transform.TransformerFactory.newInstance();
        try (ZipFile zip = new ZipFile(jarPath.toFile())) {
            DocumentBuilder builder = dbf.newDocumentBuilder();
            javax.xml.transform.Transformer transformer = tf.newTransformer();
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                String name = entry.getName();
                if (!name.startsWith("res/")) {
                    continue;
                }
                Path target = unpackRoot.resolve(name).normalize();
                if (!target.startsWith(unpackRoot.normalize())) {
                    continue;
                }
                if (entry.isDirectory()) {
                    Files.createDirectories(target);
                } else {
                    Files.createDirectories(target.getParent());
                    boolean isValuesXml = name.endsWith(".xml")
                            && (name.startsWith("res/values/") || name.startsWith("res/values-"));
                    if (isValuesXml) {
                        String baseName = target.getFileName().toString();
                        if (baseName.equals("public-final.xml")
                                || baseName.equals("public-staging.xml")
                                || baseName.equals("symbols.xml")) {
                            Files.deleteIfExists(target);
                            continue;
                        }
                        byte[] raw;
                        try (InputStream in = zip.getInputStream(entry)) {
                            raw = in.readAllBytes();
                        }
                        String text = new String(raw, StandardCharsets.UTF_8);
                        if (needsFrameworkSanitize(text)) {
                            writeSanitizedXml(builder, transformer, raw, target);
                        } else {
                            Files.write(target, raw);
                        }
                    } else {
                        try (InputStream in = zip.getInputStream(entry)) {
                            Files.copy(in, target, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                        }
                    }
                }
            }
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("Failed to unpack framework resources", e);
        }
        Files.writeString(marker, fingerprint, StandardCharsets.UTF_8);
        return resRoot;
    }

    private static boolean needsFrameworkSanitize(String text) {
        for (String tag : IGNORED_FRAMEWORK_TAGS) {
            if (text.contains("<" + tag)) {
                return true;
            }
        }
        return false;
    }

    private static void writeSanitizedXml(
            DocumentBuilder builder,
            javax.xml.transform.Transformer transformer,
            byte[] raw,
            Path target) throws Exception {
        Document doc = builder.parse(new java.io.ByteArrayInputStream(raw));
        Element root = doc.getDocumentElement();
        if (root != null) {
            Node child = root.getFirstChild();
            while (child != null) {
                Node next = child.getNextSibling();
                if (child instanceof Element el) {
                    String local = el.getLocalName() != null ? el.getLocalName() : el.getTagName();
                    if (IGNORED_FRAMEWORK_TAGS.contains(local)) {
                        root.removeChild(child);
                    }
                }
                child = next;
            }
        }
        transformer.transform(
                new javax.xml.transform.dom.DOMSource(doc),
                new javax.xml.transform.stream.StreamResult(target.toFile()));
    }

    /**
     * Parses framework res/values/attrs*.xml to populate Bridge.init's enumValueMap.
     */
    public synchronized Map<String, Map<String, Integer>> getFrameworkEnumValueMap() throws IOException {
        if (enumValueMap != null) {
            return enumValueMap;
        }
        Map<String, Map<String, Integer>> result = new HashMap<>();
        Path valuesDir = frameworkResDir.resolve("values");
        if (Files.isDirectory(valuesDir)) {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(false);
            try {
                DocumentBuilder builder = factory.newDocumentBuilder();
                try (var stream = Files.list(valuesDir)) {
                    List<Path> attrFiles = stream
                            .filter(p -> {
                                String n = p.getFileName().toString();
                                return n.startsWith("attrs") && n.endsWith(".xml");
                            })
                            .sorted()
                            .toList();
                    for (Path file : attrFiles) {
                        parseAttrsXml(builder, file, result);
                    }
                }
            } catch (Exception e) {
                throw new IOException("Failed to parse framework attrs*.xml", e);
            }
        }
        enumValueMap = result;
        return result;
    }

    private static void parseAttrsXml(
            DocumentBuilder builder, Path file, Map<String, Map<String, Integer>> out) throws Exception {
        Document doc = builder.parse(file.toFile());
        NodeList attrNodes = doc.getElementsByTagName("attr");
        for (int i = 0; i < attrNodes.getLength(); i++) {
            Node node = attrNodes.item(i);
            if (!(node instanceof Element attrEl)) {
                continue;
            }
            String attrName = attrEl.getAttribute("name");
            if (attrName == null || attrName.isEmpty()) {
                continue;
            }
            NodeList children = attrEl.getChildNodes();
            Map<String, Integer> map = null;
            for (int j = 0; j < children.getLength(); j++) {
                Node child = children.item(j);
                if (!(child instanceof Element childEl)) {
                    continue;
                }
                String tag = childEl.getTagName();
                if (!"enum".equals(tag) && !"flag".equals(tag)) {
                    continue;
                }
                String key = childEl.getAttribute("name");
                String rawVal = childEl.getAttribute("value");
                if (key == null || key.isEmpty() || rawVal == null || rawVal.isEmpty()) {
                    continue;
                }
                try {
                    int value = parseIntValue(rawVal.trim());
                    if (map == null) {
                        map = out.computeIfAbsent(attrName, k -> new HashMap<>());
                    }
                    map.put(key, value);
                } catch (NumberFormatException ignored) {
                }
            }
        }
    }

    private static int parseIntValue(String raw) {
        if (raw.startsWith("0x") || raw.startsWith("0X")) {
            return (int) Long.parseLong(raw.substring(2), 16);
        }
        return (int) Long.parseLong(raw);
    }

    private synchronized ResourceTable loadFrameworkTable(String language) throws MergingException {
        String langKey = (language == null || language.isEmpty()) ? "en" : language.toLowerCase(Locale.ROOT);
        ResourceTable cached = frameworkCacheByLang.get(langKey);
        if (cached != null) {
            return cached;
        }
        long start = System.currentTimeMillis();
        Set<String> allowedLangs = new HashSet<>();
        allowedLangs.add("en");
        allowedLangs.add(langKey);

        ResourceSet frameworkSet = new LocaleFilteredResourceSet(
                "android-framework", ResourceNamespace.ANDROID, allowedLangs);
        frameworkSet.setCheckDuplicates(false);
        frameworkSet.addSource(frameworkResDir.toFile());
        frameworkSet.loadFromFiles(LOGGER);

        // The merger and resource set are the heavy intermediate objects: they are kept in local
        // variables so only the resulting ResourceTable outlives this method.
        ResourceTable table = new ResourceTable();
        ResourceMerger merger = new ResourceMerger(0);
        merger.addDataSet(frameworkSet);
        ResourceRepositories.updateTableFromMerger(merger, table);
        frameworkCacheByLang.put(langKey, table);
        System.err.println("[preview] Loaded framework resources for lang=" + langKey
                + " in " + (System.currentTimeMillis() - start) + "ms");
        return table;
    }

    private synchronized ResourceTable loadProjectTable(
            List<Path> aarResDirs, List<Path> projectResDirs, String language) throws MergingException {
        String langKey = (language == null || language.isEmpty()) ? "en" : language.toLowerCase(Locale.ROOT);
        List<Object> cacheKey = java.util.Arrays.asList(langKey, aarResDirs, projectResDirs);
        String fingerprint = computeProjectResourcesFingerprint(aarResDirs, projectResDirs, langKey);
        ProjectResources cached = projectCacheByKey.get(cacheKey);
        if (cached != null && cached.fingerprint().equals(fingerprint)) {
            return cached.table();
        }
        // An edit made it stale: both tables of a large project may not fit in the heap.
        projectCacheByKey.remove(cacheKey);
        long start = System.currentTimeMillis();
        Set<String> allowedLangs = new HashSet<>();
        allowedLangs.add("en");
        allowedLangs.add(langKey);

        // Heavy ResourceSet/ResourceMerger instances stay local so only the compact ResourceTable
        // is retained in the bounded LRU cache across renders.
        ResourceTable projectTable = new ResourceTable();
        ResourceMerger projectMerger = new ResourceMerger(0);
        int idx = 0;
        if (aarResDirs != null) {
            for (Path dir : aarResDirs) {
                if (dir != null && Files.isDirectory(dir)) {
                    // Filter unrelated locales out of exploded AARs (often 70+ languages each)
                    // just like framework resources, cutting XML parsing time and heap churn.
                    ResourceSet set = new LocaleFilteredResourceSet(
                            "aar-" + (idx++), ResourceNamespace.RES_AUTO, allowedLangs);
                    set.setCheckDuplicates(false);
                    set.addSource(dir.toFile());
                    set.loadFromFiles(LOGGER);
                    projectMerger.addDataSet(set);
                }
            }
        }
        if (projectResDirs != null) {
            for (Path dir : projectResDirs) {
                if (dir != null && Files.isDirectory(dir)) {
                    ResourceSet set = new LocaleFilteredResourceSet(
                            "project-" + (idx++), ResourceNamespace.RES_AUTO, allowedLangs);
                    set.setCheckDuplicates(false);
                    set.addSource(dir.toFile());
                    set.loadFromFiles(LOGGER);
                    projectMerger.addDataSet(set);
                }
            }
        }
        if (projectMerger.size() > 0) {
            ResourceRepositories.updateTableFromMerger(projectMerger, projectTable);
        }
        projectCacheByKey.put(cacheKey, new ProjectResources(fingerprint, projectTable));
        System.err.println("[preview] Loaded AAR+project resources for lang=" + langKey
                + " (" + idx + " dirs) in " + (System.currentTimeMillis() - start) + "ms");
        return projectTable;
    }

    private static String computeProjectResourcesFingerprint(
            List<Path> aarResDirs, List<Path> projectResDirs, String langKey) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            md.update(langKey.getBytes(StandardCharsets.UTF_8));
            md.update((byte) '|');
            if (aarResDirs != null) {
                for (Path dir : aarResDirs) {
                    if (dir != null && Files.isDirectory(dir)) {
                        md.update(dir.toAbsolutePath().toString().getBytes(StandardCharsets.UTF_8));
                        md.update((byte) ':');
                        long mtime = Files.getLastModifiedTime(dir).toMillis();
                        md.update(Long.toString(mtime).getBytes(StandardCharsets.UTF_8));
                        md.update((byte) ';');
                    }
                }
            }
            md.update((byte) '|');
            if (projectResDirs != null) {
                for (Path dir : projectResDirs) {
                    if (dir != null && Files.isDirectory(dir)) {
                        hashDirectoryTree(dir, md);
                    }
                }
            }
            byte[] digest = md.digest();
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) {                hex.append(Character.forDigit((b >>> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            return hex.toString();
        } catch (Exception e) {
            // Fall back to a unique key so we never serve stale resources on hashing failure.
            return "nocache-" + System.nanoTime();
        }
    }

    private static void hashDirectoryTree(Path root, MessageDigest md) throws IOException {
        try (var stream = Files.walk(root)) {
            List<Path> files = stream.filter(Files::isRegularFile).sorted().toList();
            md.update(root.toAbsolutePath().toString().getBytes(StandardCharsets.UTF_8));
            md.update((byte) ':');
            for (Path file : files) {
                md.update(root.relativize(file).toString().getBytes(StandardCharsets.UTF_8));
                md.update((byte) '=');
                md.update(Long.toString(Files.size(file)).getBytes(StandardCharsets.UTF_8));
                md.update((byte) '@');
                md.update(Long.toString(Files.getLastModifiedTime(file).toMillis()).getBytes(StandardCharsets.UTF_8));
                md.update((byte) ';');
            }
        }
    }

    public ResourceResolver buildResolver(
            List<Path> aarResDirs,
            List<Path> projectResDirs,
            FolderConfiguration config,
            String themeName,
            String language) throws MergingException {
        ResourceTable frameworkTable = loadFrameworkTable(language);
        ResourceTable projectTable = loadProjectTable(aarResDirs, projectResDirs, language);

        TableResourceRepository frameworkRepo = new TableResourceRepository(frameworkTable, ResourceNamespace.ANDROID);
        TableResourceRepository projectRepo = new TableResourceRepository(projectTable, ResourceNamespace.RES_AUTO);

        Table<ResourceNamespace, ResourceType, ResourceValueMap> fwConfigured =
                ResourceRepositoryUtil.getConfiguredResources(frameworkRepo, config);
        Table<ResourceNamespace, ResourceType, ResourceValueMap> projConfigured =
                ResourceRepositoryUtil.getConfiguredResources(projectRepo, config);

        Map<ResourceNamespace, Map<ResourceType, ResourceValueMap>> allResources = new HashMap<>();
        allResources.put(ResourceNamespace.ANDROID, new HashMap<>(fwConfigured.row(ResourceNamespace.ANDROID)));
        allResources.put(ResourceNamespace.RES_AUTO, new HashMap<>(projConfigured.row(ResourceNamespace.RES_AUTO)));

        ResourceReference themeRef = parseThemeReference(themeName);
        ResourceResolver resolver = ResourceResolver.create(allResources, themeRef);
        resolver.setDeviceDefaults(ResourceResolver.LEGACY_THEME);
        return resolver;
    }

    public static ResourceReference parseThemeReference(String themeName) {
        if (themeName == null || themeName.isBlank()) {
            return ResourceReference.style(ResourceNamespace.ANDROID, "Theme.Material.Light");
        }
        String t = themeName.trim();
        if (t.startsWith("@android:style/")) {
            return ResourceReference.style(ResourceNamespace.ANDROID, t.substring("@android:style/".length()));
        }
        if (t.startsWith("android:style/")) {
            return ResourceReference.style(ResourceNamespace.ANDROID, t.substring("android:style/".length()));
        }
        if (t.startsWith("@style/")) {
            return ResourceReference.style(ResourceNamespace.RES_AUTO, t.substring("@style/".length()));
        }
        if (t.startsWith("Theme.")) {
            return ResourceReference.style(ResourceNamespace.ANDROID, t);
        }
        return ResourceReference.style(ResourceNamespace.RES_AUTO, t);
    }

    public static FolderConfiguration createFolderConfiguration(
            int widthPx,
            int heightPx,
            int densityDpi,
            boolean night,
            String localeTag,
            int apiLevel) {
        FolderConfiguration config = FolderConfiguration.createDefault();
        Density density = closestDensity(densityDpi);
        config.setDensityQualifier(new DensityQualifier(density));
        config.setNightModeQualifier(new NightModeQualifier(night ? NightMode.NIGHT : NightMode.NOTNIGHT));
        config.setScreenOrientationQualifier(new ScreenOrientationQualifier(
                widthPx > heightPx ? ScreenOrientation.LANDSCAPE : ScreenOrientation.PORTRAIT));
        config.setScreenSizeQualifier(new ScreenSizeQualifier(ScreenSize.NORMAL));
        config.setScreenRatioQualifier(new ScreenRatioQualifier(ScreenRatio.LONG));
        config.setScreenRoundQualifier(new ScreenRoundQualifier(ScreenRound.NOTROUND));
        config.setLayoutDirectionQualifier(new LayoutDirectionQualifier(LayoutDirection.LTR));

        int widthDp = Math.max(1, Math.round(widthPx * 160f / Math.max(1, densityDpi)));
        int heightDp = Math.max(1, Math.round(heightPx * 160f / Math.max(1, densityDpi)));
        config.setScreenWidthQualifier(new ScreenWidthQualifier(widthDp));
        config.setScreenHeightQualifier(new ScreenHeightQualifier(heightDp));
        config.setSmallestScreenWidthQualifier(new SmallestScreenWidthQualifier(Math.min(widthDp, heightDp)));
        config.setVersionQualifier(new VersionQualifier(apiLevel > 0 ? apiLevel : 35));

        if (localeTag != null && !localeTag.isBlank()) {
            String normalized = localeTag.trim().replace('_', '-');
            String[] parts = normalized.split("-");
            LocaleQualifier lq;
            if (parts.length >= 2 && parts[1].length() == 2) {
                lq = new LocaleQualifier(null, parts[0].toLowerCase(Locale.ROOT),
                        parts[1].toUpperCase(Locale.ROOT), null);
            } else {
                lq = new LocaleQualifier(parts[0].toLowerCase(Locale.ROOT));
            }
            config.setLocaleQualifier(lq);
        }
        return config;
    }

    public static Density closestDensity(int dpi) {
        Density exact = Density.getEnum(dpi);
        if (exact != null) {
            return exact;
        }
        return Density.create(dpi);
    }

    /**
     * Leaves out the folders of languages the preview doesn't show: the framework and libraries have
     * 70 and more, a large app many as well.
     */
    private static final class LocaleFilteredResourceSet extends ResourceSet {
        private final Set<String> allowedLanguages;

        LocaleFilteredResourceSet(String name, ResourceNamespace namespace, Set<String> allowedLanguages) {
            super(name, namespace, null, false, null);
            this.allowedLanguages = allowedLanguages.stream().map(LocaleFilteredResourceSet::current)
                    .collect(java.util.stream.Collectors.toUnmodifiableSet());
        }

        // Loading asks this of each folder; `isValidSourceFile` is only for files that change later.
        @Override
        public boolean isIgnored(File file) {
            return super.isIgnored(file) || (file.isDirectory() && !isShown(file.getName()));
        }

        private boolean isShown(String folderName) {
            if (folderName.indexOf('-') < 0) {
                return true;
            }
            FolderConfiguration fc = FolderConfiguration.getConfigForFolder(folderName);
            LocaleQualifier lq = fc == null ? null : fc.getLocaleQualifier();
            return lq == null || lq.getLanguage() == null || allowedLanguages.contains(current(lq.getLanguage()));
        }

        /** The code in use now: Android's folders still have the old ones, {@code iw}, {@code in} and {@code ji}. */
        private static String current(String language) {
            return Locale.of(language).getLanguage();
        }
    }

    private static final class TableResourceRepository extends AbstractResourceRepository {
        private final ResourceTable table;
        private final ResourceNamespace namespace;

        TableResourceRepository(ResourceTable table, ResourceNamespace namespace) {
            this.table = table;
            this.namespace = namespace;
        }

        @Override
        protected ListMultimap<String, ResourceItem> getResourcesInternal(
                ResourceNamespace ns, ResourceType resourceType) {
            ListMultimap<String, ResourceItem> map = table.get(ns, resourceType);
            return map != null ? map : com.google.common.collect.ImmutableListMultimap.of();
        }

        @Override
        public ResourceVisitor.VisitResult accept(ResourceVisitor visitor) {
            if (visitor.shouldVisitNamespace(namespace)) {
                Map<ResourceType, ListMultimap<String, ResourceItem>> row = table.row(namespace);
                if (acceptByResources(row, visitor) == ResourceVisitor.VisitResult.ABORT) {
                    return ResourceVisitor.VisitResult.ABORT;
                }
            }
            return ResourceVisitor.VisitResult.CONTINUE;
        }

        @Override
        public Collection<ResourceItem> getPublicResources(ResourceNamespace ns, ResourceType type) {
            ListMultimap<String, ResourceItem> map = table.get(ns, type);
            return map != null ? map.values() : Collections.emptyList();
        }

        @Override
        public Set<ResourceNamespace> getNamespaces() {
            return Collections.singleton(namespace);
        }

        @Override
        public Collection<SingleNamespaceResourceRepository> getLeafResourceRepositories() {
            return ImmutableList.of();
        }
    }
}
