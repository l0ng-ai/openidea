package ai.openidea.junit;

import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.io.UnsupportedEncodingException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Runs the tests given as arguments ({@code com.acme.OrderTest}, {@code com.acme.OrderTest#method},
 * or {@code --all}, {@code --package=…}, {@code --pattern=…}, see {@link Selection})
 * and reports each test as the TeamCity service messages OpenIDEA's Gradle test init script prints
 * ({@code gradleTests.gradle}). Exits with 1 when a test failed or none ran.
 *
 * <p>JUnit Platform tests run on the Platform launcher. JUnit 4 (and 3) tests run on JUnit 4's own
 * {@code JUnitCore} when the classpath has no JUnit Platform, or has one without the Vintage engine,
 * so a JUnit 4 project needs nothing beyond its {@code junit} dependency. TestNG classes run on TestNG.
 */
public final class Runner {
    private Runner() {}

    public static void main(String[] args) throws UnsupportedEncodingException {
        // The original stdout: the test frameworks' output capture replaces System.out.
        PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8");
        Reporter report = new Reporter(out);
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        dispatch(report, args, loader);
        out.println(report.summary());
        out.flush();
        System.exit(report.failed > 0 || report.tests == 0 ? 1 : 0);
    }

    /** Splits the arguments by the framework that runs their class, then runs each framework once. */
    private static void dispatch(Reporter report, String[] args, ClassLoader loader) throws UnsupportedEncodingException {
        boolean platform = present(loader, "org.junit.platform.launcher.core.LauncherFactory");
        boolean junit4 = present(loader, "org.junit.runner.JUnitCore");
        boolean vintage = present(loader, "org.junit.vintage.engine.VintageTestEngine");
        boolean testng = present(loader, "org.testng.TestNG");
        List<String> onPlatform = new ArrayList<>();
        List<String> onJunit4 = new ArrayList<>();
        List<String> onTestng = new ArrayList<>();
        for (String arg : args) {
            boolean scanned = Selection.isScan(arg);
            for (String test : scanned ? Selection.expand(arg, loader) : Collections.singletonList(arg)) {
                String name = className(test);
                if (testng && Selection.isTestng(name, loader)) onTestng.add(test);
                else if (junit4 && (!platform || (!vintage && isJunit4(name, loader)))) {
                    // A scan also finds classes that are not tests: JUnit 4 would fail them.
                    if (!scanned || isJunit4(name, loader)) onJunit4.add(test);
                } else if (platform) onPlatform.add(test);
                else if (junit4) onJunit4.add(test);
                // A class that is missing or has no test: TestNG reports it when it is the only framework.
                else if (testng && !scanned) onTestng.add(test);
                else if (!scanned) throw new IllegalStateException("No test framework on the classpath runs " + name);
            }
        }
        if (!onPlatform.isEmpty()) PlatformRunner.run(report, onPlatform.toArray(new String[0]));
        if (!onJunit4.isEmpty()) Junit4Runner.run(report, onJunit4.toArray(new String[0]), loader);
        if (!onTestng.isEmpty()) TestngRunner.run(report, onTestng, loader);
    }

    static String className(String arg) {
        int hash = arg.indexOf('#');
        return hash < 0 ? arg : arg.substring(0, hash);
    }

    private static boolean isJunit4(String name, ClassLoader loader) {
        try {
            return Junit4Runner.isJunit4(Class.forName(name, false, loader));
        } catch (ClassNotFoundException | LinkageError e) {
            return false;
        }
    }

    private static boolean present(ClassLoader loader, String name) {
        try {
            Class.forName(name, false, loader);
            return true;
        } catch (ClassNotFoundException | LinkageError e) {
            return false;
        }
    }
}
