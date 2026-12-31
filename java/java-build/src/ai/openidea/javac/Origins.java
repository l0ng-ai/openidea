package ai.openidea.javac;

import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URI;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.ServiceLoader;
import java.util.Set;
import javax.annotation.processing.Completion;
import javax.annotation.processing.Filer;
import javax.annotation.processing.Messager;
import javax.annotation.processing.ProcessingEnvironment;
import javax.annotation.processing.Processor;
import javax.annotation.processing.RoundEnvironment;
import javax.lang.model.SourceVersion;
import javax.lang.model.element.AnnotationMirror;
import javax.lang.model.element.Element;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import javax.tools.FileObject;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.StandardLocation;

/**
 * The source a file an annotation processor writes was generated from, for javac before 18.
 *
 * <p>javac 18 and later pass the source of a file's originating element as the sibling of the
 * output, so the build can follow a generated source (MapStruct's {@code FooMapperImpl}) and its
 * class to the source that produced it, and compile only that source after a change. Older javac
 * drops the originating elements, and every change then recompiled the whole module. Here the
 * processors javac would run are wrapped, as Gradle's incremental annotation processing does:
 * their {@link Filer} notes the one source file the originating elements belong to while it
 * creates a file, and {@link Server.Recording} reports it as that file's source. Files whose
 * elements span several sources (aggregating processors) or none keep no source, except those of
 * Hibernate's metamodel generator, which named no element before 5.4.
 */
final class Origins {
    /** Set while a wrapped {@link Filer} creates a file on this thread. */
    static final ThreadLocal<Creating> CURRENT = new ThreadLocal<>();

    /** A file being created, and the one source its originating elements come from (or null). */
    static final class Creating {
        final FileObject source;

        Creating(FileObject source) {
            this.source = source;
        }
    }

    private static final String HIBERNATE_METAMODEL = "org.hibernate.jpamodelgen.JPAMetaModelEntityProcessor";

    private Origins() {}

    /**
     * javac before 18, unless {@code -Dopenidea.javac.recordOrigins} (in {@code .mvn/jvm.config})
     * says otherwise: {@code false} leaves processors unwrapped, {@code true} wraps them on a
     * newer JDK too (tests).
     */
    static boolean needed() {
        String forced = System.getProperty("openidea.javac.recordOrigins");
        if (forced != null) return Boolean.parseBoolean(forced);
        String spec = System.getProperty("java.specification.version", "");
        if (spec.startsWith("1.")) return true;
        try {
            return Integer.parseInt(spec) < 18;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    /** Wrapped processors and the class loader they came from, closed after the compilation. */
    static final class Setup implements java.io.Closeable {
        final List<Processor> processors;
        private final ClassLoader loader;

        Setup(List<Processor> processors, ClassLoader loader) {
            this.processors = processors;
            this.loader = loader;
        }

        @Override
        public void close() throws IOException {
            if (loader instanceof java.io.Closeable) ((java.io.Closeable) loader).close();
        }
    }

    /**
     * The processors javac would discover for {@code options}, wrapped; null to leave discovery
     * to javac (no processing, processors on the module path, or ones that fail to load). Call
     * after {@code getTask}, which applies the path options to {@code manager}.
     */
    static Setup processors(List<String> options, JavaFileManager manager) {
        List<String> names = null;
        for (int i = 0; i < options.size(); i++) {
            String option = options.get(i);
            if (option.equals("-proc:none") || option.startsWith("--processor-module-path")) return null;
            if (option.equals("-processor") && i + 1 < options.size()) {
                names = new ArrayList<>();
                for (String name : options.get(i + 1).split(",")) if (!name.trim().isEmpty()) names.add(name.trim());
            }
        }
        ClassLoader loader = null;
        try {
            // javac's own choice: the processor path when one is set, else the class path.
            loader = manager.hasLocation(StandardLocation.ANNOTATION_PROCESSOR_PATH)
                ? manager.getClassLoader(StandardLocation.ANNOTATION_PROCESSOR_PATH)
                : manager.getClassLoader(StandardLocation.CLASS_PATH);
            if (loader == null) return null;
            List<Processor> wrapped = new ArrayList<>();
            if (names != null) {
                for (String name : names) wrapped.add(wrap((Processor) loader.loadClass(name).newInstance()));
            } else {
                Iterator<Processor> found = ServiceLoader.load(Processor.class, loader).iterator();
                while (found.hasNext()) wrapped.add(wrap(found.next()));
            }
            return new Setup(wrapped, loader);
        } catch (Throwable e) {
            // javac then loads them itself and reports what fails.
            if (loader instanceof java.io.Closeable) {
                try {
                    ((java.io.Closeable) loader).close();
                } catch (IOException ignored) {
                }
            }
            return null;
        }
    }

    /**
     * {@code processor} with a recording {@link Filer}. Lombok is left as it is: it writes no
     * files, and before 1.18.2 it cast its environment to javac's own and, failing that, quietly
     * generated nothing.
     */
    static Processor wrap(Processor processor) {
        return processor.getClass().getName().startsWith("lombok.") ? processor : new Wrapped(processor);
    }

    /**
     * The one source file among {@code originatingFiles}, else null: no originating files, or
     * several distinct ones (an aggregating processor).
     */
    static FileObject single(FileObject... originatingFiles) {
        if (originatingFiles == null || originatingFiles.length == 0) return null;
        Set<URI> uris = new LinkedHashSet<>();
        FileObject source = null;
        for (FileObject file : originatingFiles) {
            if (file == null) return null;
            URI uri = file.toUri();
            if (uri == null) return null;
            if (uris.add(uri) && uris.size() > 1) return null;
            source = file;
        }
        return uris.size() == 1 ? source : null;
    }

    /** The one source file the top-level types of {@code elements} come from, else null. */
    static FileObject sourceOf(ProcessingEnvironment env, Element[] elements) {
        if (elements == null || elements.length == 0) return null;
        try {
            // com.sun.source reflectively: the server compiles against Java 8's --release API,
            // which has no jdk.compiler. Methods are taken from these exported types, not from
            // javac's implementation classes, which strong encapsulation keeps out of reach.
            Class<?> trees = sourceApi(env, "com.sun.source.util.Trees");
            Class<?> treePath = sourceApi(env, "com.sun.source.util.TreePath");
            Class<?> unitTree = sourceApi(env, "com.sun.source.tree.CompilationUnitTree");
            Object instance = trees.getMethod("instance", ProcessingEnvironment.class).invoke(null, env);
            Method getPath = trees.getMethod("getPath", Element.class);
            Method getUnit = treePath.getMethod("getCompilationUnit");
            Method getSourceFile = unitTree.getMethod("getSourceFile");
            Set<java.net.URI> uris = new LinkedHashSet<>();
            FileObject source = null;
            for (Element element : elements) {
                Object path = element == null ? null : getPath.invoke(instance, element);
                if (path == null) return null;
                Object unit = getUnit.invoke(path);
                FileObject file = unit == null ? null : (FileObject) getSourceFile.invoke(unit);
                if (file == null) return null;
                uris.add(file.toUri());
                source = file;
            }
            return uris.size() == 1 ? source : null;
        } catch (Throwable e) {
            return null;
        }
    }

    /** A {@code com.sun.source} type of the javac running {@code env}. */
    private static Class<?> sourceApi(ProcessingEnvironment env, String name) throws ClassNotFoundException {
        ClassLoader javac = env.getClass().getClassLoader();
        try {
            return Class.forName(name, false, javac != null ? javac : ClassLoader.getSystemClassLoader());
        } catch (ClassNotFoundException e) {
            return Class.forName(name, false, ClassLoader.getSystemClassLoader());
        }
    }

    /** A processor whose {@link Filer} records origins. */
    static final class Wrapped implements Processor {
        // Named "delegate", as Lombok looks for it to reach javac's own environment.
        private final Processor delegate;

        Wrapped(Processor delegate) {
            this.delegate = delegate;
        }

        @Override
        public Set<String> getSupportedOptions() {
            return delegate.getSupportedOptions();
        }

        @Override
        public Set<String> getSupportedAnnotationTypes() {
            return delegate.getSupportedAnnotationTypes();
        }

        @Override
        public SourceVersion getSupportedSourceVersion() {
            return delegate.getSupportedSourceVersion();
        }

        @Override
        public void init(ProcessingEnvironment env) {
            delegate.init(new Environment(env, delegate.getClass().getName().equals(HIBERNATE_METAMODEL)));
        }

        @Override
        public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment round) {
            return delegate.process(annotations, round);
        }

        @Override
        public Iterable<? extends Completion> getCompletions(Element element, AnnotationMirror annotation,
                                                             ExecutableElement member, String userText) {
            return delegate.getCompletions(element, annotation, member, userText);
        }

        @Override
        public String toString() {
            return delegate.toString();
        }
    }

    /** javac's environment with a recording {@link Filer}. */
    static final class Environment implements ProcessingEnvironment {
        // Named "delegate": Lombok unwraps it to reach javac's JavacProcessingEnvironment.
        private final ProcessingEnvironment delegate;
        private final Filer filer;

        Environment(ProcessingEnvironment delegate, boolean hibernate) {
            this.delegate = delegate;
            this.filer = new RecordingFiler(delegate, hibernate);
        }

        @Override
        public Map<String, String> getOptions() {
            return delegate.getOptions();
        }

        @Override
        public Messager getMessager() {
            return delegate.getMessager();
        }

        @Override
        public Filer getFiler() {
            return filer;
        }

        @Override
        public Elements getElementUtils() {
            return delegate.getElementUtils();
        }

        @Override
        public Types getTypeUtils() {
            return delegate.getTypeUtils();
        }

        @Override
        public SourceVersion getSourceVersion() {
            return delegate.getSourceVersion();
        }

        @Override
        public Locale getLocale() {
            return delegate.getLocale();
        }

        /** {@code ProcessingEnvironment.isPreviewEnabled} (Java 13), answered by javac's environment. */
        public boolean isPreviewEnabled() {
            try {
                return (Boolean) ProcessingEnvironment.class.getMethod("isPreviewEnabled").invoke(delegate);
            } catch (ReflectiveOperationException | RuntimeException e) {
                return false;
            }
        }
    }

    /** javac's {@link Filer}, noting the source of the file being created. */
    static final class RecordingFiler implements Filer {
        private final ProcessingEnvironment env;
        // Named "delegate", as Lombok looks for it to reach javac's own Filer.
        private final Filer delegate;
        private final boolean hibernate;

        RecordingFiler(ProcessingEnvironment env, boolean hibernate) {
            this.env = env;
            this.hibernate = hibernate;
            this.delegate = env.getFiler();
        }

        /** The entity {@code p.User} whose metamodel {@code p.User_} is. */
        private Element[] entityOf(String metamodel) {
            Element entity = metamodel.endsWith("_")
                ? env.getElementUtils().getTypeElement(metamodel.substring(0, metamodel.length() - 1))
                : null;
            return entity == null ? new Element[0] : new Element[] {entity};
        }

        @Override
        public JavaFileObject createSourceFile(CharSequence name, Element... elements) throws IOException {
            if (hibernate && elements.length == 0) elements = entityOf(name.toString());
            CURRENT.set(new Creating(sourceOf(env, elements)));
            try {
                return delegate.createSourceFile(name, elements);
            } finally {
                CURRENT.remove();
            }
        }

        @Override
        public JavaFileObject createClassFile(CharSequence name, Element... elements) throws IOException {
            CURRENT.set(new Creating(sourceOf(env, elements)));
            try {
                return delegate.createClassFile(name, elements);
            } finally {
                CURRENT.remove();
            }
        }

        @Override
        public FileObject createResource(JavaFileManager.Location location, CharSequence pkg, CharSequence relativeName,
                                         Element... elements) throws IOException {
            CURRENT.set(new Creating(sourceOf(env, elements)));
            try {
                return delegate.createResource(location, pkg, relativeName, elements);
            } finally {
                CURRENT.remove();
            }
        }

        @Override
        public FileObject getResource(JavaFileManager.Location location, CharSequence pkg, CharSequence relativeName)
            throws IOException {
            return delegate.getResource(location, pkg, relativeName);
        }
    }
}
