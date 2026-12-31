package ai.openidea.jvminspect;

import ai.openidea.jvminspect.InspectCommand.Failure;
import ai.openidea.jvminspect.VmSelector.Target;
import com.sun.jdi.VMDisconnectedException;
import com.sun.jdi.VirtualMachine;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.ToolFactory;
import org.eclipse.jdt.core.util.IClassFileReader;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;

/**
 * {@code openidea.jvm.redefine [target, {files}]}: reloads class files another compiler than JDT
 * wrote. java-debug's own {@code redefineClasses} knows only the classes of JDT's builds.
 */
public final class RedefineCommand implements IDelegateCommandHandler {
    @Override
    public Object executeCommand(String command, List<Object> arguments, IProgressMonitor monitor) {
        try {
            VirtualMachine vm = InspectCommand.select(InspectCommand.connected(), Target.of(arguments.get(0)));
            List<String> names = new ArrayList<>();
            List<byte[]> classes = new ArrayList<>();
            for (Object file : (List<?>) ((Map<?, ?>) arguments.get(1)).get("files")) {
                byte[] bytes = Files.readAllBytes(Path.of((String) file));
                String name = name(bytes);
                if (name == null) throw new Failure("failed", file + " is not a class file");
                // The first output folder wins, as on the class path.
                if (names.contains(name)) continue;
                names.add(name);
                classes.add(bytes);
            }
            JavaDebugSessions.Reloaded result = JavaDebugSessions.reload(vm, names, classes)
                    .orElseThrow(() -> new Failure("noSession", "java-debug has no session for this VM"));
            return InspectCommand.ok(result.error() == null
                    ? Values.json("classes", result.classes())
                    : Values.json("classes", result.classes(), "error", result.error()));
        } catch (Failure e) {
            return InspectCommand.error(e.code, e.getMessage());
        } catch (IOException e) {
            return InspectCommand.error("failed", e.toString());
        } catch (ConnectedVms.Unsupported e) {
            return InspectCommand.error("unsupported", e.getMessage());
        } catch (org.eclipse.jdi.TimeoutException e) {
            return InspectCommand.error("timedOut", String.valueOf(e.getMessage()));
        } catch (VMDisconnectedException e) {
            return InspectCommand.error("vmNotFound", "the VM disconnected");
        }
    }

    private static String name(byte[] bytes) {
        IClassFileReader reader = ToolFactory.createDefaultClassFileReader(new java.io.ByteArrayInputStream(bytes),
                IClassFileReader.CONSTANT_POOL);
        return reader == null ? null : new String(reader.getClassName()).replace('/', '.');
    }
}
