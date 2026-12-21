package ai.openidea.android.preview;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Converts an Android {@code res/menu/*.xml} file into a synthetic Android layout XML
 * representing an ActionBar with action items and an overflow dropdown list so layoutlib
 * can render menu previews using public APIs and native resource resolution.
 */
final class MenuXmlPreview {
    private static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
    private static final String APP_NS = "http://schemas.android.com/apk/res-auto";

    private MenuXmlPreview() {}

    private static final class MenuItemEntry {
        final String title;
        final String icon;
        final boolean showAsAction;
        final boolean checkable;
        final boolean checked;
        final boolean enabled;
        final int depth;

        MenuItemEntry(
                String title,
                String icon,
                boolean showAsAction,
                boolean checkable,
                boolean checked,
                boolean enabled,
                int depth) {
            this.title = title;
            this.icon = icon;
            this.showAsAction = showAsAction;
            this.checkable = checkable;
            this.checked = checked;
            this.enabled = enabled;
            this.depth = depth;
        }
    }

    static String buildSyntheticLayout(Path menuFile, boolean night) throws IOException {
        List<MenuItemEntry> items = parseMenuItems(menuFile);
        List<MenuItemEntry> actionItems = new ArrayList<>();
        List<MenuItemEntry> overflowItems = new ArrayList<>();
        for (MenuItemEntry item : items) {
            if (item.depth == 0 && item.showAsAction && actionItems.size() < 4) {
                actionItems.add(item);
            } else {
                overflowItems.add(item);
            }
        }

        String rootBg = night ? "#121212" : "#F5F5F5";
        String barBg = night ? "#1F1F1F" : "#6200EE";
        String barFg = "#FFFFFF";
        String cardBg = night ? "#242424" : "#FFFFFF";
        String textPrimary = night ? "#ECECEC" : "#1C1B1F";
        String textDisabled = night ? "#777777" : "#9E9E9E";
        String dividerColor = night ? "#333333" : "#E0E0E0";

        StringBuilder sb = new StringBuilder();
        sb.append("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
        sb.append("<LinearLayout xmlns:android=\"http://schemas.android.com/apk/res/android\"\n");
        sb.append("    android:layout_width=\"match_parent\"\n");
        sb.append("    android:layout_height=\"match_parent\"\n");
        sb.append("    android:orientation=\"vertical\"\n");
        sb.append("    android:background=\"").append(rootBg).append("\">\n");

        // Top AppBar
        sb.append("    <LinearLayout\n");
        sb.append("        android:layout_width=\"match_parent\"\n");
        sb.append("        android:layout_height=\"56dp\"\n");
        sb.append("        android:orientation=\"horizontal\"\n");
        sb.append("        android:gravity=\"center_vertical\"\n");
        sb.append("        android:paddingStart=\"16dp\"\n");
        sb.append("        android:paddingEnd=\"8dp\"\n");
        sb.append("        android:background=\"").append(barBg).append("\">\n");
        sb.append("        <TextView\n");
        sb.append("            android:layout_width=\"0dp\"\n");
        sb.append("            android:layout_height=\"wrap_content\"\n");
        sb.append("            android:layout_weight=\"1\"\n");
        sb.append("            android:text=\"").append(escapeXml(menuFile.getFileName().toString())).append("\"\n");
        sb.append("            android:textColor=\"").append(barFg).append("\"\n");
        sb.append("            android:textSize=\"18sp\"\n");
        sb.append("            android:textStyle=\"bold\" />\n");

        for (MenuItemEntry action : actionItems) {
            if (action.icon != null && !action.icon.isBlank()) {
                sb.append("        <ImageView\n");
                sb.append("            android:layout_width=\"40dp\"\n");
                sb.append("            android:layout_height=\"40dp\"\n");
                sb.append("            android:padding=\"8dp\"\n");
                sb.append("            android:scaleType=\"centerInside\"\n");
                sb.append("            android:src=\"").append(escapeXml(action.icon)).append("\" />\n");
            } else {
                sb.append("        <TextView\n");
                sb.append("            android:layout_width=\"wrap_content\"\n");
                sb.append("            android:layout_height=\"wrap_content\"\n");
                sb.append("            android:paddingStart=\"10dp\"\n");
                sb.append("            android:paddingEnd=\"10dp\"\n");
                sb.append("            android:text=\"").append(escapeXml(action.title)).append("\"\n");
                sb.append("            android:textColor=\"").append(barFg).append("\"\n");
                sb.append("            android:textSize=\"14sp\" />\n");
            }
        }
        sb.append("    </LinearLayout>\n");

        // Overflow menu panel
        sb.append("    <LinearLayout\n");
        sb.append("        android:layout_width=\"240dp\"\n");
        sb.append("        android:layout_height=\"wrap_content\"\n");
        sb.append("        android:layout_gravity=\"end\"\n");
        sb.append("        android:layout_marginTop=\"6dp\"\n");
        sb.append("        android:layout_marginEnd=\"8dp\"\n");
        sb.append("        android:orientation=\"vertical\"\n");
        sb.append("        android:paddingTop=\"6dp\"\n");
        sb.append("        android:paddingBottom=\"6dp\"\n");
        sb.append("        android:background=\"").append(cardBg).append("\">\n");

        List<MenuItemEntry> listItems = overflowItems.isEmpty() ? items : overflowItems;
        if (listItems.isEmpty()) {
            sb.append("        <TextView\n");
            sb.append("            android:layout_width=\"match_parent\"\n");
            sb.append("            android:layout_height=\"44dp\"\n");
            sb.append("            android:gravity=\"center_vertical\"\n");
            sb.append("            android:paddingStart=\"16dp\"\n");
            sb.append("            android:paddingEnd=\"16dp\"\n");
            sb.append("            android:text=\"(empty menu)\"\n");
            sb.append("            android:textColor=\"").append(textDisabled).append("\"\n");
            sb.append("            android:textSize=\"14sp\" />\n");
        } else {
            for (int i = 0; i < listItems.size(); i++) {
                MenuItemEntry item = listItems.get(i);
                int startPad = 16 + Math.min(item.depth, 3) * 16;
                String color = item.enabled ? textPrimary : textDisabled;
                sb.append("        <LinearLayout\n");
                sb.append("            android:layout_width=\"match_parent\"\n");
                sb.append("            android:layout_height=\"48dp\"\n");
                sb.append("            android:orientation=\"horizontal\"\n");
                sb.append("            android:gravity=\"center_vertical\"\n");
                sb.append("            android:paddingStart=\"").append(startPad).append("dp\"\n");
                sb.append("            android:paddingEnd=\"16dp\">\n");
                if (item.icon != null && !item.icon.isBlank()) {
                    sb.append("            <ImageView\n");
                    sb.append("                android:layout_width=\"24dp\"\n");
                    sb.append("                android:layout_height=\"24dp\"\n");
                    sb.append("                android:layout_marginEnd=\"12dp\"\n");
                    sb.append("                android:scaleType=\"centerInside\"\n");
                    sb.append("                android:src=\"").append(escapeXml(item.icon)).append("\" />\n");
                }
                sb.append("            <TextView\n");
                sb.append("                android:layout_width=\"0dp\"\n");
                sb.append("                android:layout_height=\"wrap_content\"\n");
                sb.append("                android:layout_weight=\"1\"\n");
                sb.append("                android:text=\"").append(escapeXml(item.title)).append("\"\n");
                sb.append("                android:textColor=\"").append(color).append("\"\n");
                sb.append("                android:textSize=\"15sp\" />\n");
                if (item.checkable) {
                    sb.append("            <CheckBox\n");
                    sb.append("                android:layout_width=\"wrap_content\"\n");
                    sb.append("                android:layout_height=\"wrap_content\"\n");
                    sb.append("                android:checked=\"").append(item.checked).append("\" />\n");
                }
                sb.append("        </LinearLayout>\n");
                if (i + 1 < listItems.size()) {
                    sb.append("        <View\n");
                    sb.append("            android:layout_width=\"match_parent\"\n");
                    sb.append("            android:layout_height=\"1dp\"\n");
                    sb.append("            android:background=\"").append(dividerColor).append("\" />\n");
                }
            }
        }
        sb.append("    </LinearLayout>\n");
        sb.append("</LinearLayout>\n");
        return sb.toString();
    }

    private static List<MenuItemEntry> parseMenuItems(Path menuFile) throws IOException {
        List<MenuItemEntry> out = new ArrayList<>();
        try {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            DocumentBuilder builder = factory.newDocumentBuilder();
            Document doc = builder.parse(menuFile.toFile());
            Element root = doc.getDocumentElement();
            if (root != null) {
                collectItems(root, 0, false, out);
            }
        } catch (Exception e) {
            throw new IOException("Failed to parse menu XML " + menuFile + ": " + e.getMessage(), e);
        }
        return out;
    }

    private static void collectItems(Element parent, int depth, boolean groupCheckable, List<MenuItemEntry> out) {
        NodeList children = parent.getChildNodes();
        for (int i = 0; i < children.getLength(); i++) {
            Node node = children.item(i);
            if (!(node instanceof Element el)) {
                continue;
            }
            String tag = el.getLocalName() != null ? el.getLocalName() : el.getTagName();
            if ("group".equals(tag)) {
                String behavior = attr(el, ANDROID_NS, "checkableBehavior");
                boolean nextCheckable = groupCheckable || ("all".equals(behavior) || "single".equals(behavior));
                collectItems(el, depth, nextCheckable, out);
            } else if ("item".equals(tag)) {
                String title = attr(el, ANDROID_NS, "title");
                if (title == null || title.isBlank()) {
                    String id = attr(el, ANDROID_NS, "id");
                    title = (id != null && !id.isBlank()) ? id : "(item)";
                }
                String icon = attr(el, ANDROID_NS, "icon");
                String showAsAction = attr(el, APP_NS, "showAsAction");
                if (showAsAction == null) {
                    showAsAction = attr(el, ANDROID_NS, "showAsAction");
                }
                boolean isAction = showAsAction != null
                        && (showAsAction.contains("always") || showAsAction.contains("ifRoom"));
                String checkableAttr = attr(el, ANDROID_NS, "checkable");
                boolean checkable = checkableAttr != null ? "true".equalsIgnoreCase(checkableAttr) : groupCheckable;
                boolean checked = "true".equalsIgnoreCase(attr(el, ANDROID_NS, "checked"));
                String enabledAttr = attr(el, ANDROID_NS, "enabled");
                boolean enabled = enabledAttr == null || !"false".equalsIgnoreCase(enabledAttr);
                out.add(new MenuItemEntry(title, icon, isAction, checkable, checked, enabled, depth));

                NodeList sub = el.getChildNodes();
                for (int j = 0; j < sub.getLength(); j++) {
                    if (sub.item(j) instanceof Element subEl) {
                        String subTag = subEl.getLocalName() != null ? subEl.getLocalName() : subEl.getTagName();
                        if ("menu".equals(subTag)) {
                            collectItems(subEl, depth + 1, false, out);
                        }
                    }
                }
            }
        }
    }

    private static String attr(Element el, String ns, String localName) {
        String val = el.getAttributeNS(ns, localName);
        if (val != null && !val.isEmpty()) {
            return val;
        }
        String fallback = el.getAttribute("android:" + localName);
        if (fallback != null && !fallback.isEmpty()) {
            return fallback;
        }
        fallback = el.getAttribute("app:" + localName);
        return (fallback != null && !fallback.isEmpty()) ? fallback : null;
    }

    private static String escapeXml(String s) {
        if (s == null) {
            return "";
        }
        return s.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;");
    }
}
