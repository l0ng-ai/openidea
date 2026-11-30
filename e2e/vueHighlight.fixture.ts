import "../src/styles/tokens.css";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { openideaHighlightStyle } from "../src/editor/core/cm/highlight";
import { vueLanguage } from "../src/editor/core/cm/vue";

document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") ?? "dark";
new EditorView({
  parent: document.body,
  doc: '<template>\n  <div><Icon /><el-input v-model="x"></el-input></div>\n</template>\n',
  extensions: [vueLanguage(), syntaxHighlighting(openideaHighlightStyle)],
});
