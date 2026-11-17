import { createSignal } from "solid-js";

export default function App() {
  const [selectedFile, setSelectedFile] = createSignal("README.md");

  function File(props: { path: string; name: string }) {
    return (
      <button
        type="button"
        class="file"
        aria-current={selectedFile() === props.path ? "page" : undefined}
        onClick={() => setSelectedFile(props.path)}
      >
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M9.5 2H4v12h8V4.5L9.5 2Z" />
          <path d="M9 2v3h3" />
        </svg>
        <span>{props.name}</span>
      </button>
    );
  }

  return (
    <main class="workspace">
      <aside class="sidebar" aria-label="文件浏览器">
        <header class="pane-header">文件</header>
        <nav class="file-tree" aria-label="示例文件">
          <details open>
            <summary>celestite</summary>
            <div class="folder-content">
              <details open>
                <summary>src</summary>
                <div class="folder-content">
                  <File path="src/App.tsx" name="App.tsx" />
                  <File path="src/main.tsx" name="main.tsx" />
                  <File path="src/style.css" name="style.css" />
                </div>
              </details>
              <File path="README.md" name="README.md" />
              <File path="package.json" name="package.json" />
            </div>
          </details>
        </nav>
        <footer class="sidebar-footer">示例文件 · 未连接文件系统</footer>
      </aside>

      <section class="content" aria-label="内容显示">
        <header class="pane-header document-header">{selectedFile()}</header>
        <div class="content-placeholder">
          <span>TODO</span>
          <p>内容显示待实现</p>
        </div>
      </section>
    </main>
  );
}
