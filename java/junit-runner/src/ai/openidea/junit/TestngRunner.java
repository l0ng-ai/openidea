package ai.openidea.junit;

import java.io.PrintStream;
import java.io.UnsupportedEncodingException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.testng.IConfigurationListener;
import org.testng.ITestContext;
import org.testng.ITestListener;
import org.testng.ITestNGListener;
import org.testng.ITestResult;
import org.testng.TestNG;
import org.testng.xml.XmlClass;
import org.testng.xml.XmlInclude;
import org.testng.xml.XmlSuite;
import org.testng.xml.XmlTest;

/**
 * Runs TestNG tests through TestNG's own API, reporting each test (and each invocation of a data
 * provider) like the JUnit runners. Runs no {@code testng.xml} and writes no {@code test-output}.
 */
final class TestngRunner implements ITestListener, IConfigurationListener {
    private final Reporter report;
    /** The message attributes of each running result: invocations get their own number. */
    private final Map<ITestResult, String> ids = new ConcurrentHashMap<>();
    private final Map<String, Integer> invocations = new ConcurrentHashMap<>();
    /** The test each thread is running: its output belongs to it. */
    private final ThreadLocal<String> current = new ThreadLocal<>();

    private TestngRunner(Reporter report) {
        this.report = report;
    }

    static void run(Reporter report, List<String> args, ClassLoader loader) throws UnsupportedEncodingException {
        // Class to the methods selected in it; an empty set runs the whole class.
        Map<String, Set<String>> selected = new LinkedHashMap<>();
        Set<String> whole = new LinkedHashSet<>();
        for (String arg : args) {
            int hash = arg.indexOf('#');
            String name = Runner.className(arg);
            Set<String> methods = selected.computeIfAbsent(name, k -> new LinkedHashSet<>());
            if (hash < 0) whole.add(name);
            else methods.add(arg.substring(hash + 1));
        }

        TestngRunner listener = new TestngRunner(report);
        XmlSuite suite = new XmlSuite();
        suite.setName("OpenIDEA");
        XmlTest test = new XmlTest(suite);
        test.setName("tests");
        List<XmlClass> classes = new ArrayList<>();
        for (Map.Entry<String, Set<String>> e : selected.entrySet()) {
            try {
                XmlClass xml = new XmlClass(Class.forName(e.getKey(), false, loader));
                if (!whole.contains(e.getKey())) {
                    for (String method : e.getValue()) xml.getIncludedMethods().add(new XmlInclude(method));
                }
                classes.add(xml);
                // TestNG also runs a class's static nested test classes: only those selected may run.
                for (Class<?> nested : xml.getSupportClass().getDeclaredClasses()) {
                    if (selected.containsKey(nested.getName())) continue;
                    XmlClass skip = new XmlClass(nested);
                    skip.getExcludedMethods().add(".*");
                    classes.add(skip);
                }
            } catch (ClassNotFoundException | LinkageError error) {
                String own = Reporter.attr("name", "initializationError") + Reporter.attr("className", e.getKey());
                report.message("testStarted", own);
                report.failed(own, error);
                report.finished(own, 0);
            }
        }
        if (classes.isEmpty()) return;
        test.setXmlClasses(classes);

        TestNG testng = new TestNG(false);
        testng.setXmlSuites(Collections.singletonList(suite));
        testng.setVerbose(0);
        testng.addListener((ITestNGListener) listener);
        PrintStream stdout = System.out;
        PrintStream stderr = System.err;
        Capture out = new Capture(report, "testStdOut", listener.current::get);
        Capture err = new Capture(report, "testStdErr", listener.current::get);
        System.setOut(new PrintStream(out, true, "UTF-8"));
        System.setErr(new PrintStream(err, true, "UTF-8"));
        try {
            testng.run();
        } finally {
            System.out.flush();
            System.err.flush();
            System.setOut(stdout);
            System.setErr(stderr);
        }
    }

    private static String attrs(ITestResult result) {
        return Reporter.attr("name", result.getMethod().getMethodName())
                + Reporter.attr("className", result.getTestClass().getName());
    }

    private String id(ITestResult result) {
        return ids.computeIfAbsent(result, r -> {
            String own = attrs(r);
            Object[] parameters = r.getParameters();
            if (parameters == null || parameters.length == 0) return own;
            int index = invocations.merge(own, 1, Integer::sum);
            String values = Arrays.deepToString(parameters);
            return own + Reporter.attr("invocation", "[" + index + "] " + values.substring(1, values.length() - 1));
        });
    }

    @Override
    public void onTestStart(ITestResult result) {
        String own = id(result);
        current.set(own);
        report.message("testStarted", own);
    }

    private void end(ITestResult result) {
        System.out.flush();
        System.err.flush();
        current.remove();
        report.finished(id(result), Math.max(0, result.getEndMillis() - result.getStartMillis()));
        ids.remove(result);
    }

    @Override
    public void onTestSuccess(ITestResult result) {
        end(result);
    }

    @Override
    public void onTestFailedButWithinSuccessPercentage(ITestResult result) {
        end(result);
    }

    @Override
    public void onTestFailure(ITestResult result) {
        System.out.flush();
        report.failed(id(result), result.getThrowable());
        end(result);
    }

    @Override
    public void onTestSkipped(ITestResult result) {
        // A test skipped because its set-up failed may never have started.
        if (!ids.containsKey(result)) report.message("testStarted", id(result));
        Throwable cause = result.getThrowable();
        report.skipped(id(result), cause == null ? null : cause.getMessage());
        end(result);
    }

    @Override
    public void onStart(ITestContext context) {}

    @Override
    public void onFinish(ITestContext context) {}

    @Override
    public void onConfigurationSuccess(ITestResult result) {}

    @Override
    public void onConfigurationSkip(ITestResult result) {}

    /** A failed {@code @BeforeClass} and friends: its tests are only skipped, so it is reported itself. */
    @Override
    public void onConfigurationFailure(ITestResult result) {
        String own = attrs(result);
        report.message("testStarted", own);
        report.failed(own, result.getThrowable());
        report.finished(own, 0);
    }
}
