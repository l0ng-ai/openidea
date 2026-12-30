package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.ActionBarCallback;
import com.android.ide.common.rendering.api.AdapterBinding;
import com.android.ide.common.rendering.api.ILayoutPullParser;
import com.android.ide.common.rendering.api.LayoutlibCallback;
import com.android.ide.common.rendering.api.ResourceNamespace;
import com.android.ide.common.rendering.api.ResourceReference;
import com.android.ide.common.rendering.api.ResourceValue;
import com.android.layoutlib.bridge.Bridge;
import com.android.resources.ResourceType;
import java.io.StringReader;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.kxml2.io.KXmlParser;
import org.xmlpull.v1.XmlPullParser;

/**
 * Custom LayoutlibCallback implementation:
 * - Resolves/loads project & AndroidX views via ProjectClassLoader (falling back to MockView + MISSING_CLASS).
 * - Indexes project and transitive dependency R classes into a bidirectional int <-> ResourceReference map
 *   so stringResource(R.string.*) and Material3 internal resources resolve under nonTransitiveRClass.
 */
public final class PreviewLayoutlibCallback extends LayoutlibCallback {
    private final Bridge bridge;
    private final ProjectClassLoader projectClassLoader;
    private final RClassRegistry rClassRegistry;
    private final PreviewLayoutLog log;
    private final String applicationId;

    private final ActionBarCallback actionBarCallback = new ActionBarCallback();
    private final boolean hasAndroidXAppCompat;

    public PreviewLayoutlibCallback(
            Bridge bridge,
            ProjectClassLoader projectClassLoader,
            RClassRegistry rClassRegistry,
            PreviewLayoutLog log,
            String applicationId) {
        this.bridge = bridge;
        this.projectClassLoader = projectClassLoader;
        this.rClassRegistry = rClassRegistry;
        this.log = log;
        this.applicationId = applicationId != null ? applicationId : "com.example.preview";
        this.hasAndroidXAppCompat = checkClassExists("androidx.appcompat.app.AppCompatActivity");
        indexAllRClasses();
    }

    private boolean checkClassExists(String fqcn) {
        try {
            projectClassLoader.loadClass(fqcn);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void indexAllRClasses() {
        if (projectClassLoader.isRClassesIndexed()) {
            return;
        }
        List<String> rInnerClassNames = projectClassLoader.getRInnerClassNames();
        int registered = 0;
        int assigned = 0;
        Map<Integer, ResourceReference> compiled = new HashMap<>();
        Map<Field, ResourceReference> unassigned = new LinkedHashMap<>();
        // Register or assign IDs for all pre-discovered non-styleable R$* classes (including attr)
        // without re-opening classpath JARs on every render.
        for (String className : rInnerClassNames) {
            int dollar = className.lastIndexOf('$');
            if (dollar < 0) {
                continue;
            }
            String typeName = className.substring(dollar + 1);
            ResourceType type = ResourceType.fromClassName(typeName);
            if (type == null || type == ResourceType.STYLEABLE) {
                continue;
            }
            try {
                Class<?> cls = projectClassLoader.loadClass(className);
                for (Field field : cls.getDeclaredFields()) {
                    int mods = field.getModifiers();
                    if (!Modifier.isStatic(mods) || field.getType() != int.class) {
                        continue;
                    }
                    field.setAccessible(true);
                    ResourceReference ref = new ResourceReference(ResourceNamespace.RES_AUTO, type, field.getName());
                    int id = field.getInt(null);
                    if (id == 0) {
                        if (!Modifier.isFinal(mods)) {
                            unassigned.put(field, ref);
                        }
                        continue;
                    }
                    compiled.putIfAbsent(id, ref);
                    registered++;
                }
            } catch (Throwable ignored) {
            }
        }
        rClassRegistry.registerCompiledIds(compiled);
        for (Map.Entry<Field, ResourceReference> entry : unassigned.entrySet()) {
            try {
                entry.getKey().setInt(null, rClassRegistry.getOrGenerateResourceId(entry.getValue()));
                assigned++;
                registered++;
            } catch (IllegalAccessException ignored) {
            }
        }
        projectClassLoader.markRClassesIndexed();
        System.err.println("[preview] Indexed " + registered + " R.* resource IDs (" + assigned
                + " dynamically assigned) from " + rInnerClassNames.size() + " R$* classes");
    }

    @Override
    public Object loadView(String name, Class[] constructorSignature, Object[] constructorArgs) throws Exception {
        try {
            Class<?> clazz = projectClassLoader.loadClass(name);
            Constructor<?> ctor = findConstructor(clazz, constructorSignature);
            ctor.setAccessible(true);
            return ctor.newInstance(constructorArgs);
        } catch (ClassNotFoundException | NoClassDefFoundError e) {
            String simple = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1) : name;
            log.add("warn", "MISSING_CLASS", "Missing view class " + name + ": " + e.getMessage());
            System.err.println("[preview] MISSING_CLASS " + name + " -> MockView");
            return bridge.createMockView(simple, constructorSignature, constructorArgs);
        }
    }

    @Override
    public Object loadClass(String name, Class[] constructorSignature, Object[] constructorArgs)
            throws ClassNotFoundException {
        try {
            Class<?> clazz = projectClassLoader.loadClass(name);
            Constructor<?> ctor = findConstructor(clazz, constructorSignature);
            ctor.setAccessible(true);
            return ctor.newInstance(constructorArgs);
        } catch (ClassNotFoundException e) {
            throw e;
        } catch (Exception e) {
            throw new ClassNotFoundException("Failed to instantiate " + name, e);
        }
    }

    private static Constructor<?> findConstructor(Class<?> clazz, Class<?>[] signature) throws NoSuchMethodException {
        try {
            return clazz.getDeclaredConstructor(signature);
        } catch (NoSuchMethodException e) {
            for (Constructor<?> c : clazz.getDeclaredConstructors()) {
                Class<?>[] params = c.getParameterTypes();
                if (params.length != signature.length) {
                    continue;
                }
                boolean match = true;
                for (int i = 0; i < params.length; i++) {
                    if (!params[i].isAssignableFrom(signature[i])) {
                        match = false;
                        break;
                    }
                }
                if (match) {
                    return c;
                }
            }
            throw e;
        }
    }

    @Override
    public Class<?> findClass(String name) throws ClassNotFoundException {
        return projectClassLoader.loadClass(name);
    }

    @Override
    public boolean isClassLoaded(String name) {
        try {
            projectClassLoader.loadClass(name);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    @Override
    public ResourceReference resolveResourceId(int id) {
        return rClassRegistry.resolveResourceId(id);
    }

    @Override
    public int getOrGenerateResourceId(ResourceReference resource) {
        return rClassRegistry.getOrGenerateResourceId(resource);
    }

    @Override
    public ILayoutPullParser getParser(ResourceValue layoutResource) {
        if (layoutResource == null || layoutResource.getValue() == null) {
            return null;
        }
        Path file = Path.of(layoutResource.getValue());
        if (!Files.isRegularFile(file)) {
            return null;
        }
        try {
            ResourceNamespace ns = layoutResource.getNamespace() != null
                    ? layoutResource.getNamespace()
                    : ResourceNamespace.RES_AUTO;
            return LayoutPullParser.fromFile(file, ns);
        } catch (Exception e) {
            log.error("PARSER", "Failed to open parser for " + file, e, null, null);
            return null;
        }
    }

    @Override
    public AdapterBinding getAdapterBinding(Object viewObject, Map<String, String> attributes) {
        return null;
    }

    @Override
    public ActionBarCallback getActionBarCallback() {
        return actionBarCallback;
    }

    @Override
    public String getApplicationId() {
        return applicationId;
    }

    @Override
    public String getResourcePackage() {
        return applicationId;
    }

    @Override
    public boolean hasAndroidXAppCompat() {
        return hasAndroidXAppCompat;
    }

    @Override
    public boolean hasLegacyAppCompat() {
        return false;
    }

    @Override
    public boolean isResourceNamespacingRequired() {
        return false;
    }

    @Override
    public XmlPullParser createXmlParserForPsiFile(String fileName) {
        return createXmlParserForFile(fileName);
    }

    @Override
    public XmlPullParser createXmlParserForFile(String fileName) {
        if (fileName == null) {
            return null;
        }
        Path file = Path.of(fileName);
        if (!Files.isRegularFile(file)) {
            return null;
        }
        try {
            KXmlParser parser = LayoutPullParser.createPlainParser();
            parser.setInput(new StringReader(Files.readString(file, StandardCharsets.UTF_8)));
            return parser;
        } catch (Exception e) {
            log.error("XML_PARSER", "Failed to parse XML file " + fileName, e, null, null);
            return null;
        }
    }

    @Override
    public XmlPullParser createXmlParser() {
        try {
            return LayoutPullParser.createPlainParser();
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    @Override
    public void error(String message, String... details) {
        String full = details != null && details.length > 0 ? message + " " + String.join(" ", details) : message;
        log.add("error", "CALLBACK_ERROR", full);
        System.err.println("[preview CALLBACK ERROR] " + full);
    }

    @Override
    public void error(String message, Throwable t) {
        log.error("CALLBACK_ERROR", message, t, null, null);
    }

    @Override
    public void error(Throwable t) {
        log.error("CALLBACK_ERROR", t != null ? t.getMessage() : "error", t, null, null);
    }

    @Override
    public void warn(String message, Throwable t) {
        log.warning("CALLBACK_WARN", message + (t != null ? ": " + t : ""), null, null);
    }

    @Override
    public void warn(Throwable t) {
        log.warning("CALLBACK_WARN", t != null ? t.toString() : "warn", null, null);
    }
}
