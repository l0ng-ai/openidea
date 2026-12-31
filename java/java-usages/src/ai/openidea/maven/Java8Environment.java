package ai.openidea.maven;

import java.util.List;
import java.util.Map;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.launching.JavaRuntime;
import org.eclipse.m2e.core.project.IMavenProjectFacade;
import org.eclipse.m2e.core.project.configurator.AbstractProjectConfigurator;
import org.eclipse.m2e.core.project.configurator.ProjectConfigurationRequest;
import org.eclipse.m2e.jdt.IClasspathDescriptor;
import org.eclipse.m2e.jdt.IJavaProjectConfigurator;

public final class Java8Environment extends AbstractProjectConfigurator implements IJavaProjectConfigurator {
    @Override
    public void configureRawClasspath(ProjectConfigurationRequest request, IClasspathDescriptor classpath,
            IProgressMonitor monitor) throws CoreException {
        redirectOutput(request, classpath, monitor);
        for (var entry : classpath.getEntryDescriptors()) {
            if (entry.getEntryKind() != IClasspathEntry.CPE_CONTAINER || !entry.isPomDerived()
                    || !JavaRuntime.JRE_CONTAINER.equals(entry.getPath().segment(0))
                    || !"JavaSE/compact3-1.8".equals(JavaRuntime.getExecutionEnvironmentId(entry.getPath()))) continue;
            var root = request.mavenProjectFacade().getProject().getLocation();
            if (root == null || root.append(".classpath").toFile().exists() || explicitProfile(request, monitor)) return;
            var full = JavaRuntime.getExecutionEnvironmentsManager().getEnvironment("JavaSE-1.8");
            var vm = full == null ? null : full.getDefaultVM();
            if (vm != null && full.isStrictlyCompatible(vm)) {
                entry.setPath(JavaRuntime.newJREContainerPath(full));
            }
            return;
        }
    }

    private static void redirectOutput(ProjectConfigurationRequest request, IClasspathDescriptor classpath,
            IProgressMonitor monitor) {
        var facade = request.mavenProjectFacade();
        var folder = CompilerOutput.folder(facade.getProject(), monitor);
        if (folder == null) return;
        for (var entry : classpath.getEntryDescriptors()) {
            if (entry.getEntryKind() != IClasspathEntry.CPE_SOURCE) continue;
            // Generated sources name no output of their own: they use the module's default one.
            var output = entry.getOutputLocation() != null ? entry.getOutputLocation() : facade.getOutputLocation();
            if (output != null) entry.setOutputLocation(CompilerOutput.redirect(folder, output));
        }
    }

    private boolean explicitProfile(ProjectConfigurationRequest request, IProgressMonitor monitor) throws CoreException {
        var facade = request.mavenProjectFacade();
        for (var execution : getMojoExecutions(request, monitor)) {
            List<?> args = facade.getMojoParameterValue(execution, "compilerArgs", List.class, monitor);
            if (args != null && args.contains("-profile")) return true;
            String argument = facade.getMojoParameterValue(execution, "compilerArgument", String.class, monitor);
            if (argument != null && List.of(argument.split("\\s+")).contains("-profile")) return true;
            Map<?, ?> options = facade.getMojoParameterValue(execution, "compilerArguments", Map.class, monitor);
            if (options != null && (options.containsKey("profile") || options.containsKey("-profile"))) return true;
        }
        return false;
    }

    @Override
    public void configure(ProjectConfigurationRequest request, IProgressMonitor monitor) {}

    @Override
    public void configureClasspath(IMavenProjectFacade facade, IClasspathDescriptor classpath, IProgressMonitor monitor) {}
}
