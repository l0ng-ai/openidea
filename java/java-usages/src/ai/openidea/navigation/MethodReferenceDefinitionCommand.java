package ai.openidea.navigation;

import ai.openidea.Documents;
import java.util.List;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.IField;
import org.eclipse.jdt.core.IMember;
import org.eclipse.jdt.core.IMethod;
import org.eclipse.jdt.core.IType;
import org.eclipse.jdt.core.ITypeRoot;
import org.eclipse.jdt.core.dom.ASTNode;
import org.eclipse.jdt.core.dom.CompilationUnit;
import org.eclipse.jdt.core.dom.ExpressionMethodReference;
import org.eclipse.jdt.core.dom.IMethodBinding;
import org.eclipse.jdt.core.dom.ITypeBinding;
import org.eclipse.jdt.core.dom.MethodReference;
import org.eclipse.jdt.core.dom.NodeFinder;
import org.eclipse.jdt.core.dom.SimpleName;
import org.eclipse.jdt.core.dom.SuperMethodReference;
import org.eclipse.jdt.core.dom.TypeMethodReference;
import org.eclipse.jdt.core.manipulation.CoreASTProvider;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.eclipse.jdt.ls.core.internal.JDTUtils;
import org.eclipse.jdt.ls.core.internal.handlers.JsonRpcHelpers;
import org.eclipse.lsp4j.Location;

/**
 * Resolves a method reference (for example {@code Child::getGoodsSpace}) to the declaration
 * of the referenced method. JDT's selection-based definition request can return the
 * functional interface method ({@code Function.apply}) when the method is inherited;
 * bindings retain the actual method identity instead.
 */
public final class MethodReferenceDefinitionCommand implements IDelegateCommandHandler {
    @Override
    public Object executeCommand(String command, List<Object> arguments, IProgressMonitor monitor) throws Exception {
        Documents.awaitChanges(monitor);
        String uri = (String) arguments.get(0);
        int line = ((Number) arguments.get(1)).intValue();
        int column = ((Number) arguments.get(2)).intValue();
        ITypeRoot root = JDTUtils.resolveTypeRoot(uri);
        if (root == null || !root.exists()) return List.of();
        CompilationUnit ast = CoreASTProvider.getInstance().getAST(root, CoreASTProvider.WAIT_YES, monitor);
        if (ast == null) return List.of();
        int offset = JsonRpcHelpers.toOffset(root, line, column);
        if (offset < 0) return List.of();

        MethodReference reference = enclosingReference(ast, offset);
        if (reference == null) return List.of();
        SimpleName name = methodName(reference);
        if (name == null) return List.of();
        int start = name.getStartPosition();
        if (offset < start || offset > start + name.getLength()) return List.of();

        IMethodBinding binding = reference.resolveMethodBinding();
        if (binding == null) return List.of();
        IMethodBinding declaration = binding.getMethodDeclaration();
        if (declaration == null) return List.of();
        Location location = locationOf(declaration);
        return location == null ? List.of() : List.of(location);
    }

    /**
     * The declaration's source location. Lombok-generated accessors have a binding and a Java
     * element but no source range; then the field the accessor reads (or the declaring type)
     * is the closest source declaration. Without this fallback the standard definition request
     * stays at the functional interface method.
     */
    private static Location locationOf(IMethodBinding declaration) throws Exception {
        var element = declaration.getJavaElement();
        Location location = element == null ? null : JDTUtils.toLocation(element);
        if (location != null) return location;
        if (element instanceof IMember member && member.getClassFile() != null)
            return JDTUtils.toLocation(member.getClassFile());

        ITypeBinding owner = declaration.getDeclaringClass();
        if (owner == null) return null;
        var ownerElement = owner.getJavaElement();
        if (!(ownerElement instanceof IType type) || !type.exists()) return null;

        for (IMethod method : type.getMethods()) {
            if (!method.getElementName().equals(declaration.getName())) continue;
            if (method.getNumberOfParameters() != declaration.getParameterTypes().length) continue;
            location = JDTUtils.toLocation(method);
            if (location != null) return location;
        }

        String fieldName = propertyName(declaration.getName());
        if (fieldName != null) {
            IField field = type.getField(fieldName);
            if (field.exists()) {
                location = JDTUtils.toLocation(field);
                if (location != null) return location;
            }
        }
        return JDTUtils.toLocation(type);
    }

    /** The field name of a bean accessor (`getUpdateTime` / `setUpdateTime` / `isEnabled`). */
    private static String propertyName(String methodName) {
        String rest;
        if (methodName.startsWith("get") || methodName.startsWith("set")) {
            rest = methodName.substring(3);
        } else if (methodName.startsWith("is")) {
            rest = methodName.substring(2);
        } else {
            return null;
        }
        if (rest.isEmpty()) return null;
        if (rest.length() > 1 && Character.isUpperCase(rest.charAt(0)) && Character.isUpperCase(rest.charAt(1))) {
            return rest;
        }
        return Character.toLowerCase(rest.charAt(0)) + rest.substring(1);
    }

    private static MethodReference enclosingReference(CompilationUnit ast, int offset) {
        ASTNode leaf = new NodeFinder(ast, offset, 1).getCoveringNode();
        for (ASTNode node = leaf; node != null; node = node.getParent()) {
            if (node instanceof MethodReference reference) return reference;
        }
        return null;
    }

    private static SimpleName methodName(MethodReference reference) {
        return switch (reference) {
            case TypeMethodReference type -> type.getName();
            case ExpressionMethodReference expression -> expression.getName();
            case SuperMethodReference superReference -> superReference.getName();
            default -> null;
        };
    }
}
