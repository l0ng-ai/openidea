package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.ILayoutPullParser;
import com.android.ide.common.rendering.api.ResourceNamespace;
import java.io.IOException;
import java.io.InputStream;
import java.io.Reader;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.kxml2.io.KXmlParser;
import org.xmlpull.v1.XmlPullParser;
import org.xmlpull.v1.XmlPullParserException;

/**
 * Namespace-aware ILayoutPullParser backed by kxml2, preserving the tools namespace
 * (required by ComposeViewAdapter to read tools:composableName and related attributes).
 */
public final class LayoutPullParser implements ILayoutPullParser {
    private static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
    private static final String TOOLS_NS = "http://schemas.android.com/tools";

    private final KXmlParser delegate = new KXmlParser();
    private final ResourceNamespace layoutNamespace;
    private final String cookiePrefix;
    private boolean hasToolsNamespace;

    private LayoutPullParser(ResourceNamespace layoutNamespace, String cookiePrefix) throws XmlPullParserException {
        this.layoutNamespace = layoutNamespace != null ? layoutNamespace : ResourceNamespace.RES_AUTO;
        this.cookiePrefix = cookiePrefix != null ? cookiePrefix : "layout";
        this.delegate.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, true);
    }

    public static LayoutPullParser fromFile(Path file, ResourceNamespace namespace)
            throws IOException, XmlPullParserException {
        LayoutPullParser parser = new LayoutPullParser(namespace, file.getFileName().toString());
        String content = Files.readString(file, StandardCharsets.UTF_8);
        parser.delegate.setInput(new StringReader(content));
        return parser;
    }

    public static LayoutPullParser fromXml(String xml, ResourceNamespace namespace, String name)
            throws XmlPullParserException {
        LayoutPullParser parser = new LayoutPullParser(namespace, name);
        parser.delegate.setInput(new StringReader(xml));
        return parser;
    }

    public static KXmlParser createPlainParser() throws XmlPullParserException {
        KXmlParser parser = new KXmlParser();
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, true);
        return parser;
    }

    @Override
    public Object getViewCookie() {
        return cookiePrefix + ":" + delegate.getLineNumber() + ":" + delegate.getColumnNumber();
    }

    @Override
    public ResourceNamespace getLayoutNamespace() {
        return layoutNamespace;
    }

    @Override
    public void setFeature(String name, boolean state) throws XmlPullParserException {
        delegate.setFeature(name, state);
    }

    @Override
    public boolean getFeature(String name) {
        return delegate.getFeature(name);
    }

    @Override
    public void setProperty(String name, Object value) throws XmlPullParserException {
        delegate.setProperty(name, value);
    }

    @Override
    public Object getProperty(String name) {
        return delegate.getProperty(name);
    }

    @Override
    public void setInput(Reader in) throws XmlPullParserException {
        delegate.setInput(in);
    }

    @Override
    public void setInput(InputStream inputStream, String inputEncoding) throws XmlPullParserException {
        delegate.setInput(inputStream, inputEncoding);
    }

    @Override
    public String getInputEncoding() {
        return delegate.getInputEncoding();
    }

    @Override
    public void defineEntityReplacementText(String entityName, String replacementText) throws XmlPullParserException {
        delegate.defineEntityReplacementText(entityName, replacementText);
    }

    @Override
    public int getNamespaceCount(int depth) throws XmlPullParserException {
        return delegate.getNamespaceCount(depth);
    }

    @Override
    public String getNamespacePrefix(int pos) throws XmlPullParserException {
        return delegate.getNamespacePrefix(pos);
    }

    @Override
    public String getNamespaceUri(int pos) throws XmlPullParserException {
        return delegate.getNamespaceUri(pos);
    }

    @Override
    public String getNamespace(String prefix) {
        return delegate.getNamespace(prefix);
    }

    @Override
    public int getDepth() {
        return delegate.getDepth();
    }

    @Override
    public String getPositionDescription() {
        return delegate.getPositionDescription();
    }

    @Override
    public int getLineNumber() {
        return delegate.getLineNumber();
    }

    @Override
    public int getColumnNumber() {
        return delegate.getColumnNumber();
    }

    @Override
    public boolean isWhitespace() throws XmlPullParserException {
        return delegate.isWhitespace();
    }

    @Override
    public String getText() {
        return delegate.getText();
    }

    @Override
    public char[] getTextCharacters(int[] holderForStartAndLength) {
        return delegate.getTextCharacters(holderForStartAndLength);
    }

    @Override
    public String getNamespace() {
        return delegate.getNamespace();
    }

    @Override
    public String getName() {
        return delegate.getName();
    }

    @Override
    public String getPrefix() {
        return delegate.getPrefix();
    }

    @Override
    public boolean isEmptyElementTag() throws XmlPullParserException {
        return delegate.isEmptyElementTag();
    }

    @Override
    public int getAttributeCount() {
        return delegate.getAttributeCount();
    }

    @Override
    public String getAttributeNamespace(int index) {
        return delegate.getAttributeNamespace(index);
    }

    @Override
    public String getAttributeName(int index) {
        return delegate.getAttributeName(index);
    }

    @Override
    public String getAttributePrefix(int index) {
        return delegate.getAttributePrefix(index);
    }

    @Override
    public String getAttributeType(int index) {
        return delegate.getAttributeType(index);
    }

    @Override
    public boolean isAttributeDefault(int index) {
        return delegate.isAttributeDefault(index);
    }

    @Override
    public String getAttributeValue(int index) {
        return delegate.getAttributeValue(index);
    }

    @Override
    public String getAttributeValue(String namespace, String name) {
        if (hasToolsNamespace && ANDROID_NS.equals(namespace)) {
            String toolsValue = delegate.getAttributeValue(TOOLS_NS, name);
            if (toolsValue != null) {
                return toolsValue;
            }
        }
        return delegate.getAttributeValue(namespace, name);
    }

    @Override
    public int getEventType() throws XmlPullParserException {
        return delegate.getEventType();
    }

    @Override
    public int next() throws XmlPullParserException, IOException {
        int tagType = delegate.next();
        updateToolsNamespace(tagType);
        return tagType;
    }

    @Override
    public int nextToken() throws XmlPullParserException, IOException {
        int tagType = delegate.nextToken();
        updateToolsNamespace(tagType);
        return tagType;
    }

    private void updateToolsNamespace(int tagType) {
        if ((!hasToolsNamespace && tagType == XmlPullParser.START_TAG)
                || (hasToolsNamespace && tagType == XmlPullParser.END_TAG)) {
            hasToolsNamespace = delegate.getNamespace("tools") != null;
        }
    }

    @Override
    public void require(int type, String namespace, String name) throws XmlPullParserException, IOException {
        delegate.require(type, namespace, name);
    }

    @Override
    public String nextText() throws XmlPullParserException, IOException {
        return delegate.nextText();
    }

    @Override
    public int nextTag() throws XmlPullParserException, IOException {
        return delegate.nextTag();
    }
}
