/** Dev-only page served at /image-preview-test.html for checking preview dismissal. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentImage } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { copyImageAction } from "@/features/agents/imageActions";
import { ImagePreview } from "@/features/agents/ImagePreview";
import "@/styles/global.css";

registerAction(copyImageAction);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="460" viewBox="0 0 800 460">
  <rect width="800" height="460" fill="#eef2f7"/>
  <rect x="24" y="24" width="752" height="412" rx="12" fill="#fff" stroke="#c8d2df"/>
  <text x="400" y="210" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#26364a">Image preview test</text>
  <text x="400" y="260" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#60718a">Click anywhere outside the dialog to close it</text>
</svg>`;
const sample: AgentImage = { mimeType: "image/svg+xml", data: btoa(svg), name: "image.png" };

function Harness() {
  const [image, setImage] = useState<AgentImage | null>(null);
  const [status, setStatus] = useState("未打开");
  return (
    <main>
      <h1>图片预览测试页</h1>
      <p>
        使用真实的 <code>ImagePreview</code> 组件，验证以下行为：
      </p>
      <ul>
        <li>点击“打开预览”，然后点击弹窗外的任意位置，应自动关闭。</li>
        <li>点击图片或弹窗内部，不应关闭。</li>
        <li>右上角的关闭按钮和 Esc 键仍可关闭；底部不再有 Close 按钮。</li>
      </ul>
      <button
        className="open"
        type="button"
        onClick={() => {
          setStatus("预览已打开");
          setImage(sample);
        }}
      >
        打开预览
      </button>
      <p>状态：{status}</p>
      <ImagePreview
        image={image}
        onClose={() => {
          setImage(null);
          setStatus("已关闭");
        }}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
