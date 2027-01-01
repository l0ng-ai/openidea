package ai.openidea.javac.maven;

import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import javax.inject.Named;
import javax.inject.Singleton;
import org.apache.maven.project.MavenProject;
import org.eclipse.aether.RepositorySystemSession;
import org.eclipse.aether.artifact.Artifact;
import org.eclipse.aether.artifact.DefaultArtifact;
import org.eclipse.aether.repository.LocalArtifactRequest;
import org.eclipse.aether.repository.LocalRepositoryManager;
import org.eclipse.aether.repository.WorkspaceReader;
import org.eclipse.aether.repository.WorkspaceRepository;

/**
 * The linked projects of other reactors, for Maven's own resolution too (plugins that resolve
 * dependencies, imported BOMs): Maven chains the {@code ide} workspace reader after the reactor.
 * With {@code -Dopenidea.build.workspace=<file>} (lines {@code groupId:artifactId:version}, the
 * project's POM, its classes and its test classes folder, tab-separated, the last empty when the
 * IDE doesn't build its tests), those projects resolve from that POM and those folders. A line
 * without folders is a parent POM that Maven doesn't look for in the project, and the project below
 * it when that is such a parent too: it only stands in for one that isn't installed.
 *
 * <p>The reactor's own projects that aren't installed can resolve to their folders too. Maven gives
 * those only after their compile phase, which the prepare run doesn't reach. {@link BuildModel}
 * opens them while Maven resolves for goals that don't use the classes.
 */
@Named("ide")
@Singleton
public final class LinkedWorkspace implements WorkspaceReader {
    private final WorkspaceRepository repository = new WorkspaceRepository("openidea-linked");
    private Map<String, File[]> linked;
    private final Map<String, File> packaged = new HashMap<>();
    private Map<String, File[]> reactor = Collections.emptyMap();
    private RepositorySystemSession session;
    /** Read on the threads of Maven's resolvers too. */
    private volatile boolean open;

    @Override public WorkspaceRepository getRepository() {
        return repository;
    }

    @Override public File findArtifact(Artifact artifact) {
        File jar = packaged.get(key(artifact) + "\t" + artifact.getExtension() + "\t" + artifact.getClassifier());
        if (jar != null) return jar;
        File file = find(linked(), artifact);
        if (file != null && linked().get(key(artifact))[1] == null) {
            try {
                used().createNewFile();
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
        }
        return file == null && open && isMissing(artifact) ? find(reactor, artifact) : file;
    }

    synchronized void session(RepositorySystemSession session) {
        this.session = session;
        packaged.clear();
        String manifest = System.getProperty("openidea.launch.artifacts");
        if (manifest != null) {
            try {
                for (String line : Files.readAllLines(new File(manifest).toPath(), StandardCharsets.UTF_8)) {
                    int at = line.lastIndexOf('\t');
                    if (at > 0) packaged.put(line.substring(0, at), new File(line.substring(at + 1)));
                }
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
        }
        linked = null;
        if (used() != null) used().delete();
    }

    /** Record what package actually produced, including custom final names and attached jars. */
    static void record(File manifest, List<MavenProject> projects) throws IOException {
        StringBuilder out = new StringBuilder();
        for (MavenProject project : projects) {
            String id = project.getGroupId() + ":" + project.getArtifactId() + ":" + project.getVersion();
            out.append(id).append("\tpom\t\t").append(project.getFile()).append('\n');
            append(out, id, project.getArtifact());
            for (org.apache.maven.artifact.Artifact artifact : project.getAttachedArtifacts())
                append(out, id, artifact);
        }
        Files.write(manifest.toPath(), out.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void append(StringBuilder out, String id, org.apache.maven.artifact.Artifact artifact) {
        File file = artifact.getFile();
        if (file == null || !file.isFile()) return;
        String classifier = artifact.getClassifier();
        out.append(id).append('\t').append(artifact.getArtifactHandler().getExtension()).append('\t')
            .append(classifier == null ? "" : classifier).append('\t').append(file).append('\n');
    }

    /** Tells the IDE that this run took a parent POM from the file. */
    private static File used() {
        String file = System.getProperty("openidea.build.workspace");
        return file == null ? null : new File(file + ".used");
    }

    void open(boolean open) {
        this.open = open;
    }

    /** The projects of the session, with the folders this run gave them. */
    void reactor(Map<String, MavenProject> projects) {
        Map<String, File[]> folders = new HashMap<>();
        projects.forEach((key, p) -> folders.put(key, new File[] {p.getFile(),
            new File(p.getBuild().getOutputDirectory()), new File(p.getBuild().getTestOutputDirectory())}));
        reactor = folders;
    }

    /** Whether it is of the reactor and not installed. Maven always finds the POMs of its reactor. */
    boolean isMissing(Artifact artifact) {
        return reactor.containsKey(key(artifact)) && !"pom".equals(artifact.getExtension())
            && !isInstalled(artifact);
    }

    /** Or downloaded: Maven decides whether it takes that file. */
    private boolean isInstalled(Artifact artifact) {
        LocalRepositoryManager local = session.getLocalRepositoryManager();
        return new File(local.getRepository().getBasedir(), local.getPathForLocalArtifact(artifact)).isFile()
            || local.find(session, new LocalArtifactRequest(artifact, null, null)).getFile() != null; // maven.repo.local.tail
    }

    @Override public List<String> findVersions(Artifact artifact) {
        File[] files = linked().get(key(artifact));
        return files != null && files[1] != null ? Collections.singletonList(artifact.getBaseVersion())
            : Collections.<String>emptyList();
    }

    private synchronized Map<String, File[]> linked() {
        if (linked == null) linked = read(System.getProperty("openidea.build.workspace"));
        return linked;
    }

    static String key(Artifact artifact) {
        return artifact.getGroupId() + ":" + artifact.getArtifactId() + ":" + artifact.getBaseVersion();
    }

    /** The linked projects the file lists, by coordinates: POM, classes, test classes (or null). */
    private Map<String, File[]> read(String file) {
        Map<String, File[]> linked = new HashMap<>();
        if (file == null) return linked;
        try {
            for (String line : Files.readAllLines(new File(file).toPath(), StandardCharsets.UTF_8)) {
                String[] parts = line.split("\t", -1);
                if (parts.length != 4) continue;
                if (parts[2].isEmpty()) {
                    if ((parts[3].isEmpty() || linked.containsKey(parts[3])) && session != null
                        && !isInstalled(new DefaultArtifact(parts[0].replaceFirst(":(?=[^:]*$)", ":pom:"))))
                        linked.putIfAbsent(parts[0], new File[] {new File(parts[1]), null, null});
                } else linked.put(parts[0], new File[] {new File(parts[1]), new File(parts[2]),
                        parts[3].isEmpty() ? null : new File(parts[3])});
            }
        } catch (IOException e) {
            // Without the file, other reactors' projects resolve from the repositories.
        }
        return linked;
    }

    /**
     * The POM, main jar or tests jar of a linked project, as the workspace has them; null for
     * anything else (a shaded or other classifier jar, a tests jar the IDE doesn't build), which
     * is what was installed.
     */
    static File find(Map<String, File[]> linked, Artifact artifact) {
        File[] files = linked.get(key(artifact));
        if (files == null) return null;
        if ("pom".equals(artifact.getExtension())) return files[0];
        if (!"jar".equals(artifact.getExtension())) return null;
        String classifier = artifact.getClassifier();
        if (!classifier.isEmpty() && !"tests".equals(classifier)) return null;
        boolean tests = "tests".equals(classifier) || "test-jar".equals(artifact.getProperty("type", ""));
        File dir = files[tests ? 2 : 1];
        if (dir != null) dir.mkdirs();
        return dir;
    }
}
