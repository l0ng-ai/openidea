package ai.openidea.android.preview;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;

/**
 * Resident single-file Kotlin compiler daemon using only the public
 * {@code org.jetbrains.kotlin.cli.jvm.K2JVMCompiler#exec(PrintStream, String...)} CLI API.
 *
 * <p>Protocol (line-delimited over stdin/stdout):
 * <ul>
 *   <li>Request line: path to a {@code K2JVMCompiler} argfile (without leading {@code @}), or {@code __EXIT__}.</li>
 *   <li>Response line: compact JSON {@code {"exitCode":0,"output":"..."}}.</li>
 * </ul>
 */
public final class KotlinFastCompileDaemon {
    private KotlinFastCompileDaemon() {}

    public static void main(String[] args) throws Exception {
        Class<?> compilerClass = Class.forName("org.jetbrains.kotlin.cli.jvm.K2JVMCompiler");
        Object compiler = compilerClass.getConstructor().newInstance();
        Method execMethod = compilerClass.getMethod("exec", PrintStream.class, String[].class);

        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        PrintStream protocolOut = System.out;

        String line;
        while ((line = reader.readLine()) != null) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            if ("__EXIT__".equals(trimmed)) {
                break;
            }
            int exitCode = 1;
            String outputText;
            ByteArrayOutputStream baos = new ByteArrayOutputStream(4096);
            try (PrintStream ps = new PrintStream(baos, true, StandardCharsets.UTF_8)) {
                String[] compilerArgs = new String[] { "@" + trimmed };
                Object exitEnum = execMethod.invoke(compiler, ps, compilerArgs);
                if (exitEnum != null) {
                    try {
                        Method getCode = exitEnum.getClass().getMethod("getCode");
                        Object codeObj = getCode.invoke(exitEnum);
                        if (codeObj instanceof Number n) {
                            exitCode = n.intValue();
                        }
                    } catch (Throwable ignored) {
                        exitCode = "OK".equals(exitEnum.toString()) ? 0 : 1;
                    }
                }
                ps.flush();
                outputText = baos.toString(StandardCharsets.UTF_8);
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                outputText = baos.toString(StandardCharsets.UTF_8) + "\n" + cause;
                exitCode = 1;
            }
            protocolOut.println("{\"exitCode\":" + exitCode + ",\"output\":\"" + escapeJson(outputText) + "\"}");
            protocolOut.flush();
        }
    }

    private static String escapeJson(String s) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        return sb.toString();
    }
}
