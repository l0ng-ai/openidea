package ai.openidea;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.compiler.ITerminalSymbols;
import org.eclipse.jdt.core.dom.rewrite.ImportRewrite;
import org.eclipse.jdt.core.search.*;
import org.eclipse.jdt.core.manipulation.CoreASTProvider;
import org.eclipse.jdt.internal.corext.dom.ScopeAnalyzer;
import org.eclipse.jdt.internal.corext.util.TypeFilter;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.eclipse.jdt.ls.core.internal.JDTUtils;
import org.eclipse.jdt.ls.core.internal.TextEditConverter;
import org.eclipse.jdt.ls.core.internal.handlers.JsonRpcHelpers;

/** Fallback for an unresolved Type. when normal completion has no method proposals. */
public final class StaticMethodsCommand implements IDelegateCommandHandler {
    @Override
    public Object executeCommand(String command, List<Object> args, IProgressMonitor monitor) throws Exception {
        Documents.awaitChanges(monitor);
        ICompilationUnit unit = JDTUtils.resolveCompilationUnit((String) args.get(0));
        if (unit == null) return List.of();
        int offset = JsonRpcHelpers.toOffset(unit, ((Number) args.get(1)).intValue(), ((Number) args.get(2)).intValue());
        String text = unit.getSource();
        if (offset < 1 || offset > text.length()) return List.of();
        int dot = wordStart(text, offset) - 1;
        if (dot < 1 || text.charAt(dot) != '.') return List.of();
        int start = wordStart(text, dot);
        if (start == dot || !Character.isUpperCase(text.charAt(start))) return List.of();
        var scanner = ToolFactory.createScanner(false, false, false, JavaCore.latestSupportedJavaVersion());
        scanner.setSource(text.toCharArray());
        while (scanner.getNextToken() != ITerminalSymbols.TokenNameEOF
                && scanner.getCurrentTokenEndPosition() < start) {
            // Skip tokens before the receiver, including strings and text blocks.
        }
        if (scanner.getCurrentTokenStartPosition() != start) return List.of();
        String name = text.substring(start, dot);
        var ast = CoreASTProvider.getInstance().getAST(unit, CoreASTProvider.WAIT_YES, monitor);
        if (ast == null) return List.of();
        for (var binding : new ScopeAnalyzer(ast).getDeclarationsInScope(start, ScopeAnalyzer.VARIABLES)) {
            if (name.equals(binding.getName())) return List.of();
        }
        List<IType> types = new ArrayList<>();
        new SearchEngine().searchAllTypeNames(null, SearchPattern.R_EXACT_MATCH, name.toCharArray(),
                SearchPattern.R_EXACT_MATCH | SearchPattern.R_CASE_SENSITIVE, IJavaSearchConstants.TYPE,
                SearchEngine.createJavaSearchScope(new IJavaElement[] {unit.getJavaProject()}),
                new TypeNameMatchRequestor() {
                    @Override public void acceptTypeNameMatch(TypeNameMatch match) {
                        if (match.getAccessibility() == IAccessRule.K_ACCESSIBLE && Flags.isPublic(match.getModifiers())
                                && !TypeFilter.isFiltered(match)) types.add(match.getType());
                    }
                }, IJavaSearchConstants.CANCEL_IF_NOT_READY_TO_SEARCH, monitor);
        List<Object> items = new ArrayList<>();
        for (IType type : types) {
            if (monitor.isCanceled()) break;
            ImportRewrite imports = ImportRewrite.create(unit, true);
            String owner = type.getFullyQualifiedName('.');
            if (!name.equals(imports.addImport(owner)) || !imports.hasRecordedChanges()) continue;
            var edits = new TextEditConverter(unit, imports.rewriteImports(monitor)).convert();
            for (IMethod method : type.getMethods()) {
                int flags = method.getFlags();
                if (!Flags.isStatic(flags) || !Flags.isPublic(flags) || Flags.isSynthetic(flags)) continue;
                String label = method.getElementName();
                String signature = Signature.toString(method.getSignature(), label, null, false, true);
                items.add(Map.of("label", label, "kind", 2, "detail", owner + " · " + signature,
                        "labelDetails", Map.of("detail", signature.substring(signature.indexOf('(')), "description", owner),
                        "insertText", label, "additionalTextEdits", edits));
            }
        }
        return items;
    }

    private static int wordStart(String text, int end) {
        while (end > 0 && Character.isJavaIdentifierPart(text.charAt(end - 1))) end--;
        return end;
    }
}
