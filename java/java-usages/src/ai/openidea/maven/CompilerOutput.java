package ai.openidea.maven;

import java.nio.file.Files;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.eclipse.core.resources.IFolder;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.eclipse.jdt.ls.core.internal.JavaLanguageServerPlugin;

/**
 * Has JDT write a Maven module's classes to a folder of the JDT LS workspace. In {@code target/classes}
 * they replace the classes javac compiled, and a clean JDT build empties the folder while Maven reads it.
 *
 * <p>The module's default output stays Maven's, so its runtime classpath still names {@code target/classes}.
 * {@code openidea.java.compilerOutputs} answers {@code {Maven's folder: JDT's folder}} for a launch of
 * the classes JDT compiled, and creates the former where they are missing.
 */
public final class CompilerOutput implements IDelegateCommandHandler {
    private static final String FOLDER = ".openidea-classes";

    @Override
    public Object executeCommand(String command, List<Object> arguments, IProgressMonitor monitor) throws Exception {
        var outputs = new TreeMap<String, String>();
        var root = ResourcesPlugin.getWorkspace().getRoot();
        for (var project : JavaCore.create(root).getJavaProjects()) {
            for (var entry : project.getRawClasspath()) {
                IPath output = entry.getOutputLocation();
                if (!redirected(output)) continue;
                var folder = root.getFolder(output.uptoSegment(1).append(output.removeFirstSegments(2)));
                var maven = folder.getLocation();
                var jdt = root.getFolder(output).getLocation();
                if (maven == null || jdt == null || outputs.put(maven.toOSString(), jdt.toOSString()) != null) continue;
                // A runtime classpath leaves out a folder the workspace doesn't know (after `mvn clean`).
                Files.createDirectories(maven.toPath());
                folder.refreshLocal(IResource.DEPTH_ZERO, monitor);
            }
        }
        return Map.copyOf(outputs);
    }

    /** The folder JDT compiles {@code project} into, or null where its classes stay in Maven's. */
    public static IFolder folder(IProject project, IProgressMonitor monitor) {
        var root = project.getLocation();
        // The link would be written to a .project file the module owns.
        if (root == null || root.append(".project").toFile().exists()) return null;
        var folder = project.getFolder(FOLDER);
        // Not under .metadata, where the workspace allows no links.
        var location = project.getWorkspace().getRoot().getLocation().append(FOLDER).append(project.getName());
        try {
            if (!folder.isLinked() || !location.equals(folder.getLocation())) {
                location.toFile().mkdirs();
                folder.createLink(location, IResource.REPLACE | IResource.ALLOW_MISSING_LOCAL, monitor);
                folder.setDerived(true, monitor);
            }
            return folder;
        } catch (CoreException e) {
            // The module still has to be imported.
            JavaLanguageServerPlugin.logException("Compiling " + project.getName() + " into Maven's output folders", e);
            return null;
        }
    }

    /** Where {@code folder} holds the classes of a source folder whose {@code output} is Maven's. */
    public static IPath redirect(IFolder folder, IPath output) {
        return redirected(output) || output.segmentCount() < 2
                ? output : folder.getFullPath().append(output.removeFirstSegments(1));
    }

    public static IClasspathEntry redirect(IFolder folder, IClasspathEntry entry, IPath defaultOutput) {
        if (entry.getEntryKind() != IClasspathEntry.CPE_SOURCE) return entry;
        IPath output = entry.getOutputLocation() == null ? defaultOutput : entry.getOutputLocation();
        IPath target = redirect(folder, output);
        return target.equals(entry.getOutputLocation()) ? entry
                : JavaCore.newSourceEntry(entry.getPath(), entry.getInclusionPatterns(), entry.getExclusionPatterns(),
                        target, entry.getExtraAttributes());
    }

    private static boolean redirected(IPath output) {
        return output != null && output.segmentCount() > 2 && FOLDER.equals(output.segment(1));
    }
}
