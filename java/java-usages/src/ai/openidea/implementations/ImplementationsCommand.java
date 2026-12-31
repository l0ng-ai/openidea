package ai.openidea.implementations;

import ai.openidea.Documents;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.search.IJavaSearchScope;
import org.eclipse.jdt.core.search.SearchEngine;
import org.eclipse.jdt.internal.core.CreateTypeHierarchyOperation;
import org.eclipse.jdt.internal.core.DefaultWorkingCopyOwner;
import org.eclipse.jdt.internal.core.JavaModelManager;
import org.eclipse.jdt.internal.corext.util.MethodOverrideTester;
import org.eclipse.jdt.launching.JavaRuntime;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.eclipse.jdt.ls.core.internal.JDTUtils;
import org.eclipse.jdt.ls.core.internal.JavaLanguageServerPlugin;
import org.eclipse.lsp4j.Location;

/**
 * Implementations of the type or method at a position, looked up in the workspace's own code
 * only (source folders and bridged Kotlin classes): {@code {locations, complete}}. The standard
 * request builds the type hierarchy over every dependency jar too, which takes long in a project
 * with many dependencies. {@code complete} when the type is declared in the sources, which no
 * dependency extends; otherwise the client also asks the standard request for the dependencies'
 * implementations.
 */
public final class ImplementationsCommand implements IDelegateCommandHandler {
    /** Classpath attribute of the Kotlin bridge's library entries (`java/kotlin-bridge`). */
    private static final String KOTLIN_OUTPUT = "ai.openidea.kotlin";

    @Override
    public Object executeCommand(String command, List<Object> arguments, IProgressMonitor monitor) throws Exception {
        Documents.awaitChanges(monitor);
        List<Location> locations = new ArrayList<>();
        boolean complete = find(arguments, locations, monitor);
        return Map.of("locations", locations, "complete", complete);
    }

    /** Adds the implementations to {@code result}; whether they are all there are. */
    private static boolean find(List<Object> arguments, List<Location> result, IProgressMonitor monitor) throws Exception {
        String uri = (String) arguments.get(0);
        int line = ((Number) arguments.get(1)).intValue();
        int column = ((Number) arguments.get(2)).intValue();
        ITypeRoot root = JDTUtils.resolveTypeRoot(uri);
        if (root == null) return false;
        var preferences = JavaLanguageServerPlugin.getPreferencesManager();
        IJavaElement element = JDTUtils.findElementAtSelection(root, line, column, preferences, monitor);
        IMethod method = null;
        IType type;
        if (element instanceof IMethod m) {
            int flags = m.getFlags();
            if (m.isConstructor() || Flags.isStatic(flags) || Flags.isPrivate(flags) || Flags.isFinal(flags)) return false;
            method = m;
            type = m.getDeclaringType();
        } else if (element instanceof IType t) {
            type = t;
        } else {
            return false;
        }
        if (type == null || type.getJavaProject() == null) return false;
        implementations(type, method, hierarchy(type, false, monitor), result, monitor);
        return !type.isBinary();
    }

    /**
     * The subtypes of {@code type} in the workspace's own code, and with {@code libraries} in its
     * dependencies too, except the JDK.
     */
    static ITypeHierarchy hierarchy(IType type, boolean libraries, IProgressMonitor monitor) throws JavaModelException {
        Set<IJavaElement> roots = new LinkedHashSet<>();
        for (IJavaProject project : JavaCore.create(ResourcesPlugin.getWorkspace().getRoot()).getJavaProjects()) {
            for (IPackageFragmentRoot root : project.getPackageFragmentRoots()) {
                if (root.getKind() == IPackageFragmentRoot.K_SOURCE || isKotlinOutput(root) || libraries && !isJdk(root)) {
                    roots.add(root);
                }
            }
        }
        // IType.newTypeHierarchy's operation over these roots: the index narrows the subtypes to the
        // files that name a supertype, where a region hierarchy resolves every type in the region.
        ICompilationUnit[] workingCopies = JavaModelManager.getJavaModelManager().getWorkingCopies(DefaultWorkingCopyOwner.PRIMARY, true);
        IJavaSearchScope scope = SearchEngine.createJavaSearchScope(roots.toArray(IJavaElement[]::new));
        CreateTypeHierarchyOperation operation = new CreateTypeHierarchyOperation(type, workingCopies, scope, true);
        operation.runOperation(monitor);
        return operation.getResult();
    }

    /** Adds the classes implementing {@code type}, or the declarations implementing its {@code method}. */
    static void implementations(IType type, IMethod method, ITypeHierarchy hierarchy, List<Location> result,
            IProgressMonitor monitor) throws JavaModelException {
        Set<IMember> seen = new HashSet<>();
        for (IType subtype : hierarchy.getAllSubtypes(type)) {
            if (monitor.isCanceled()) throw new OperationCanceledException();
            IMember found;
            if (method == null) {
                found = subtype.isInterface() ? null : subtype;
            } else {
                // Seen from the subtype, so its type arguments substitute the method's type variables.
                IMethod overriding = new MethodOverrideTester(subtype, hierarchy).findOverridingMethodInType(subtype, method);
                if (overriding == null && !subtype.isInterface()) overriding = inherited(subtype, method, monitor);
                found = overriding == null || Flags.isAbstract(overriding.getFlags()) ? null : overriding;
            }
            Location location = found == null || !seen.add(found) ? null : JDTUtils.toLocation(found);
            if (location != null) result.add(location);
        }
    }

    static boolean isJdk(IPackageFragmentRoot root) throws JavaModelException {
        if (root.getKind() != IPackageFragmentRoot.K_BINARY) return false;
        if (root.getModuleDescription() != null && root.getPath().toString().endsWith("jrt-fs.jar")) return true;
        IClasspathEntry entry = root.getRawClasspathEntry();
        return entry != null && entry.getEntryKind() == IClasspathEntry.CPE_CONTAINER
                && JavaRuntime.JRE_CONTAINER.equals(entry.getPath().segment(0));
    }

    /**
     * The method of a superclass of {@code type} that implements {@code method} for it: a class
     * that implements an interface with a method it inherits from a class that doesn't.
     */
    private static IMethod inherited(IType type, IMethod method, IProgressMonitor monitor) throws JavaModelException {
        ITypeHierarchy supertypes = type.newSupertypeHierarchy(monitor);
        MethodOverrideTester tester = new MethodOverrideTester(type, supertypes);
        for (IType s = supertypes.getSuperclass(type); s != null; s = supertypes.getSuperclass(s)) {
            if (s.isInterface()) break;
            IMethod found = tester.findOverridingMethodInType(s, method);
            if (found != null) return found;
        }
        return null;
    }

    /** The project's compiled Kotlin classes, attached as a library by the Kotlin bridge. */
    private static boolean isKotlinOutput(IPackageFragmentRoot root) throws JavaModelException {
        if (root.getKind() != IPackageFragmentRoot.K_BINARY) return false;
        IClasspathEntry entry = root.getRawClasspathEntry();
        if (entry == null) return false;
        for (IClasspathAttribute attribute : entry.getExtraAttributes()) {
            if (KOTLIN_OUTPUT.equals(attribute.getName()) && "true".equals(attribute.getValue())) return true;
        }
        return false;
    }
}
