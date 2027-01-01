package ai.openidea.implementations;

import ai.openidea.Documents;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.eclipse.jdt.ls.core.internal.JDTUtils;
import org.eclipse.jdt.ls.core.internal.JavaLanguageServerPlugin;
import org.eclipse.lsp4j.Location;

/**
 * Implementations of the types and methods at several positions of a library class, one list per
 * position, for the editor's gutter. They come from the workspace's own code and its dependencies.
 * Those of a JDK type come from the workspace's own code alone: thousands of library classes
 * implement one. One hierarchy per type answers for the type and all of its methods.
 */
public final class ImplementationMarkersCommand implements IDelegateCommandHandler {
    @Override
    public Object executeCommand(String command, List<Object> arguments, IProgressMonitor monitor) throws Exception {
        Documents.awaitChanges(monitor);
        String uri = (String) arguments.get(0);
        @SuppressWarnings("unchecked")
        List<List<Number>> positions = (List<List<Number>>) arguments.get(1);
        List<List<Location>> found = new ArrayList<>(positions.size());
        ITypeRoot root = JDTUtils.resolveTypeRoot(uri, true, monitor);
        if (root == null) return found;
        var preferences = JavaLanguageServerPlugin.getPreferencesManager();
        Map<IType, ITypeHierarchy> hierarchies = new HashMap<>();
        try {
            for (List<Number> position : positions) {
                if (monitor.isCanceled()) throw new OperationCanceledException();
                List<Location> locations = new ArrayList<>();
                found.add(locations);
                IJavaElement element = JDTUtils.findElementAtSelection(
                        root, position.get(0).intValue(), position.get(1).intValue(), preferences, monitor);
                IMethod method = element instanceof IMethod m ? binary(m) : null;
                IType type = method != null ? method.getDeclaringType() : element instanceof IType t ? binary(t) : null;
                if (type == null || element instanceof IMethod && !overridable(method)) continue;
                ITypeHierarchy hierarchy = hierarchies.get(type);
                if (hierarchy == null) {
                    boolean jdk = type.getAncestor(IJavaElement.PACKAGE_FRAGMENT_ROOT) instanceof IPackageFragmentRoot r
                            && ImplementationsCommand.isJdk(r);
                    hierarchies.put(type, hierarchy = ImplementationsCommand.hierarchy(type, !jdk, monitor));
                }
                ImplementationsCommand.implementations(type, method, hierarchy, locations, monitor);
            }
        } finally {
            JDTUtils.discardClassFileWorkingCopy(root);
        }
        return found;
    }

    private static boolean overridable(IMethod method) throws JavaModelException {
        int flags = method.getFlags();
        return !method.isConstructor() && !Flags.isStatic(flags) && !Flags.isPrivate(flags) && !Flags.isFinal(flags);
    }

    /** The class file's type for one in its decompiled source: subtypes name the former. */
    private static IType binary(IType type) throws JavaModelException {
        if (type.isBinary()) return type;
        return type.getJavaProject().findType(type.getFullyQualifiedName());
    }

    private static IMethod binary(IMethod method) throws JavaModelException {
        if (method.isBinary()) return method;
        IType type = binary(method.getDeclaringType());
        IMethod[] methods = type == null ? null : type.findMethods(method);
        return methods == null || methods.length == 0 ? null : methods[0];
    }
}
