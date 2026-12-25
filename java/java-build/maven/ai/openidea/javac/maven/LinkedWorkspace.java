package ai.openidea.javac.maven;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import javax.inject.Named;
import javax.inject.Singleton;
import org.eclipse.aether.artifact.Artifact;
import org.eclipse.aether.repository.WorkspaceReader;
import org.eclipse.aether.repository.WorkspaceRepository;

/**
 * The linked projects of other reactors, for Maven's own resolution too (plugins that resolve
 * dependencies, imported BOMs): Maven chains the {@code ide} workspace reader after the reactor.
 * With {@code -Dopenidea.build.workspace=<file>} (lines {@code groupId:artifactId:version}, the
 * project's POM, its classes and its test classes folder, tab-separated, the last empty when the
 * IDE doesn't build its tests), those projects resolve from that POM and those folders.
 */
@Named("ide")
@Singleton
public final class LinkedWorkspace implements WorkspaceReader {
    private final WorkspaceRepository repository = new WorkspaceRepository("openidea-linked");
    private Map<String, File[]> linked;

    @Override public WorkspaceRepository getRepository() {
        return repository;
    }

    @Override public File findArtifact(Artifact artifact) {
        return find(linked(), artifact);
    }

    @Override public List<String> findVersions(Artifact artifact) {
        return linked().containsKey(key(artifact)) ? Collections.singletonList(artifact.getBaseVersion())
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
    static Map<String, File[]> read(String file) {
        Map<String, File[]> linked = new HashMap<>();
        if (file == null) return linked;
        try {
            for (String line : Files.readAllLines(new File(file).toPath(), StandardCharsets.UTF_8)) {
                String[] parts = line.split("\t", -1);
                if (parts.length == 4)
                    linked.put(parts[0], new File[] {new File(parts[1]), new File(parts[2]),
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
