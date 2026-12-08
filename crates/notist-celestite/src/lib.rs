//! Celestite-specific WASM/Rust bridge over `notist::WorkspaceSession` and
//! `notist-html`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use notist::{
    Attrs, Block, BlockKind, CustomNode, DiagnosticPhase, EditorDocument, Inline, Span,
    Utf16OffsetMap, Utf16Range, WidgetSlotKind, WidgetValue, WorkspaceSession,
};
use notist_html::{
    RenderHooks, collect_custom_nodes, escape_attribute, escape_text, is_safe_url, render_block_to,
    render_inline_to, write_common_attrs,
};
use serde::{Deserialize, Serialize};

/// Evaluated & HTML-rendered widget item for Celestite's CodeMirror 6 surface.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWidgetItem {
    pub slot_id: u32,
    pub kind: WidgetSlotKind,
    pub is_block: bool,
    pub from: u32,
    pub to: u32,
    pub html: Option<String>,
    pub error: Option<String>,
}

/// External Web Component discovered inside evaluated `CustomNode`s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiredComponent {
    pub tag: String,
    pub module_path: String,
    pub name: String,
    pub script_candidates: Vec<String>,
}

/// Complete warm-path widget evaluation payload for a single document.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWidgetsOutput {
    pub widgets: Vec<PreviewWidgetItem>,
    pub components: Vec<RequiredComponent>,
    pub missing_imports: Vec<String>,
    pub missing_data: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticItem {
    pub from: u32,
    pub to: u32,
    pub phase: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolItem {
    pub name: String,
    pub detail: Option<String>,
    pub kind: String,
    pub from: u32,
    pub to: u32,
    pub children: Vec<SymbolItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocAnalysisOutput {
    pub diagnostics: Vec<DiagnosticItem>,
    pub symbols: Vec<SymbolItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverOutput {
    pub from: u32,
    pub to: u32,
    pub contents: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionOutput {
    pub label: String,
    pub kind: String,
    pub detail: Option<String>,
    pub from: u32,
    pub to: u32,
}

/// Stateful incremental Notist session tailored for Celestite.
#[derive(Default)]
pub struct CelestiteSession {
    inner: WorkspaceSession,
}

impl CelestiteSession {
    pub fn new() -> Self {
        Self {
            inner: WorkspaceSession::new(),
        }
    }

    pub fn set_file(&mut self, path: &str, content: &str) -> bool {
        self.inner.set_file(path, content)
    }

    pub fn remove_file(&mut self, path: &str) -> bool {
        self.inner.remove_file(path)
    }

    pub fn list_missing_imports(&self, path: &str) -> Vec<String> {
        self.inner.list_missing_imports(path)
    }

    pub fn parse_editor_decor(&self, path: &str) -> Option<EditorDocument<Utf16Range>> {
        self.inner.editor_decors(path).map(|arc| (*arc).clone())
    }

    pub fn eval_preview_widgets(&self, path: &str) -> Option<PreviewWidgetsOutput> {
        let doc_widgets = self.inner.eval_widgets(path)?;
        let mut custom_nodes: BTreeSet<(String, String)> = BTreeSet::new();

        for w in &doc_widgets.widgets {
            if let Ok(val) = &w.value {
                match val {
                    WidgetValue::Block(b) => custom_nodes.extend(collect_custom_nodes(b)),
                    WidgetValue::Inline(i) => {
                        let tmp = Block::new(BlockKind::Paragraph(i.clone()), Attrs::empty(), Span::DUMMY);
                        custom_nodes.extend(collect_custom_nodes(&tmp));
                    }
                }
            }
        }

        let mut tags: BTreeMap<(String, String), String> = BTreeMap::new();
        let mut components: Vec<RequiredComponent> = Vec::with_capacity(custom_nodes.len());
        for (module_path, name) in custom_nodes {
            let tag = make_web_component_tag(&module_path, &name);
            let script_candidates = component_script_candidates(&module_path, &name);
            tags.insert((module_path.clone(), name.clone()), tag.clone());
            components.push(RequiredComponent {
                tag,
                module_path,
                name,
                script_candidates,
            });
        }

        let mut hooks = CelestiteRenderHooks {
            doc_path: path.to_owned(),
            tags,
        };

        let mut widgets = Vec::with_capacity(doc_widgets.widgets.len());
        for w in doc_widgets.widgets {
            match w.value {
                Ok(WidgetValue::Block(block)) => {
                    let mut html = String::new();
                    render_block_to(&block, &mut hooks, &mut html);
                    widgets.push(PreviewWidgetItem {
                        slot_id: w.slot_id,
                        kind: w.kind,
                        is_block: w.is_block,
                        from: w.range.from,
                        to: w.range.to,
                        html: Some(html),
                        error: None,
                    });
                }
                Ok(WidgetValue::Inline(inline)) => {
                    let mut html = String::new();
                    render_inline_to(&inline, &mut hooks, &mut html);
                    widgets.push(PreviewWidgetItem {
                        slot_id: w.slot_id,
                        kind: w.kind,
                        is_block: w.is_block,
                        from: w.range.from,
                        to: w.range.to,
                        html: Some(html),
                        error: None,
                    });
                }
                Err(error) => {
                    widgets.push(PreviewWidgetItem {
                        slot_id: w.slot_id,
                        kind: w.kind,
                        is_block: w.is_block,
                        from: w.range.from,
                        to: w.range.to,
                        html: None,
                        error: Some(error),
                    });
                }
            }
        }

        Some(PreviewWidgetsOutput {
            widgets,
            components,
            missing_imports: doc_widgets.missing_imports,
            missing_data: doc_widgets.missing_data,
        })
    }

    pub fn analyze_doc(&self, path: &str) -> DocAnalysisOutput {
        let Some(src) = self.inner.get_file(path) else {
            return DocAnalysisOutput::default();
        };
        let utf16_map = self
            .inner
            .utf16_map(path)
            .unwrap_or_else(|| std::sync::Arc::new(Utf16OffsetMap::new(&src)));
        let analysis = self.inner.analyze_doc(path);
        let norm = normalize_rel(path);

        let diagnostics = analysis
            .diagnostics()
            .iter()
            .filter(|d| d.module == norm)
            .map(|d| {
                let r = utf16_map.span_to_utf16(d.span());
                let phase = match d.phase() {
                    DiagnosticPhase::Parse => "parse",
                    DiagnosticPhase::Type => "type",
                };
                DiagnosticItem {
                    from: r.from,
                    to: r.to,
                    phase: phase.to_owned(),
                    message: d.message(),
                }
            })
            .collect();

        let symbols = analysis
            .document_symbols(&norm)
            .iter()
            .map(|s| convert_symbol(s, &utf16_map))
            .collect();

        DocAnalysisOutput {
            diagnostics,
            symbols,
        }
    }

    pub fn hover(&self, path: &str, utf16_offset: u32) -> Option<HoverOutput> {
        let src = self.inner.get_file(path)?;
        let utf16_map = self
            .inner
            .utf16_map(path)
            .unwrap_or_else(|| std::sync::Arc::new(Utf16OffsetMap::new(&src)));
        let byte_offset = utf16_map.utf16_to_byte(utf16_offset);
        let analysis = self.inner.analyze_doc(path);
        let norm = normalize_rel(path);
        let h = analysis.hover(&norm, byte_offset)?;
        let r = utf16_map.span_to_utf16(h.span);
        Some(HoverOutput {
            from: r.from,
            to: r.to,
            contents: h.contents.clone(),
        })
    }

    pub fn completions(&self, path: &str, utf16_offset: u32) -> Vec<CompletionOutput> {
        let Some(src) = self.inner.get_file(path) else {
            return Vec::new();
        };
        let utf16_map = self
            .inner
            .utf16_map(path)
            .unwrap_or_else(|| std::sync::Arc::new(Utf16OffsetMap::new(&src)));
        let byte_offset = utf16_map.utf16_to_byte(utf16_offset);
        let analysis = self.inner.analyze_doc(path);
        let norm = normalize_rel(path);
        analysis
            .completions(&norm, byte_offset)
            .into_iter()
            .map(|c| {
                let r = utf16_map.span_to_utf16(c.replace_span);
                let kind = format!("{:?}", c.kind).to_ascii_lowercase();
                CompletionOutput {
                    label: c.label,
                    kind,
                    detail: c.detail,
                    from: r.from,
                    to: r.to,
                }
            })
            .collect()
    }
}

fn convert_symbol(sym: &notist::DocumentSymbol, map: &Utf16OffsetMap) -> SymbolItem {
    let r = map.span_to_utf16(sym.span);
    SymbolItem {
        name: sym.name.clone(),
        detail: sym.detail.clone(),
        kind: format!("{:?}", sym.kind).to_ascii_lowercase(),
        from: r.from,
        to: r.to,
        children: sym
            .children
            .iter()
            .map(|c| convert_symbol(c, map))
            .collect(),
    }
}

struct CelestiteRenderHooks {
    doc_path: String,
    tags: BTreeMap<(String, String), String>,
}

impl RenderHooks for CelestiteRenderHooks {
    fn web_component_tag(&self, custom: &CustomNode) -> Option<&str> {
        self.tags
            .get(&(custom.module.to_string(), custom.name.to_string()))
            .map(String::as_str)
    }

    fn render_link(&mut self, target: &str, label: &Inline, attrs: &Attrs, out: &mut String)
    where
        Self: Sized,
    {
        if is_safe_url(target) {
            let _ = write!(
                out,
                "<a class=\"notist-link\" href=\"{0}\" data-notist-href=\"{0}\"",
                escape_attribute(target)
            );
            write_common_attrs(attrs, false, out);
            out.push('>');
            render_inline_to(label, self, out);
            out.push_str("</a>");
        } else {
            render_inline_to(label, self, out);
        }
    }

    fn render_image(&mut self, target: &str, alt: &str, attrs: &Attrs, out: &mut String) {
        if !is_safe_url(target) {
            return;
        }
        let resolved_src = if is_external_url(target) {
            target.to_owned()
        } else {
            let rel = resolve_relative_asset(&self.doc_path, target);
            build_celestite_file_url(&rel)
        };
        let _ = write!(
            out,
            "<img src=\"{}\" alt=\"{}\" data-notist-src=\"{}\" loading=\"lazy\" decoding=\"async\"",
            escape_attribute(&resolved_src),
            escape_attribute(alt),
            escape_attribute(target)
        );
        write_common_attrs(attrs, false, out);
        out.push('>');
    }

    fn render_math(&mut self, expr: &str, is_block: bool, attrs: &Attrs, out: &mut String) {
        let tag = if is_block { "div" } else { "span" };
        let _ = write!(
            out,
            "<{tag} class=\"notist-math\" data-math-block=\"{}\"",
            if is_block { "true" } else { "false" }
        );
        write_common_attrs(attrs, false, out);
        out.push('>');
        out.push_str(&escape_text(expr));
        let _ = write!(out, "</{tag}>");
    }
}

fn normalize_rel(path: &str) -> String {
    let owned = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in owned.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn is_external_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("celestite-file://")
}

fn resolve_relative_asset(doc_path: &str, rel_target: &str) -> String {
    let clean_target = rel_target.split(['?', '#']).next().unwrap_or(rel_target);
    if let Some(stripped) = clean_target.strip_prefix('/') {
        return normalize_rel(stripped);
    }
    let norm_doc = normalize_rel(doc_path);
    let base_dir = norm_doc.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    if base_dir.is_empty() {
        normalize_rel(clean_target)
    } else {
        normalize_rel(&format!("{base_dir}/{clean_target}"))
    }
}

fn build_celestite_file_url(rel_path: &str) -> String {
    let encoded: Vec<String> = rel_path.split('/').map(percent_encode_segment).collect();
    format!("celestite-file://workspace/{}", encoded.join("/"))
}

fn percent_encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn slug_ident(s: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "x".to_owned()
    } else {
        out
    }
}

fn make_web_component_tag(module_path: &str, name: &str) -> String {
    let stem = module_path
        .strip_suffix(".not")
        .unwrap_or(module_path)
        .strip_suffix("/lib")
        .unwrap_or_else(|| module_path.strip_suffix(".not").unwrap_or(module_path));
    format!("notist-{}-{}", slug_ident(stem), slug_ident(name))
}

fn component_script_candidates(module_path: &str, name: &str) -> Vec<String> {
    let norm = normalize_rel(module_path);
    let dir = norm.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    if dir.is_empty() {
        vec![format!("{name}.js"), format!("{name}/index.js")]
    } else {
        vec![
            format!("{dir}/{name}.js"),
            format!("{dir}/{name}/index.js"),
        ]
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct NotistCelestiteSession {
        inner: CelestiteSession,
    }

    #[wasm_bindgen]
    impl NotistCelestiteSession {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            Self {
                inner: CelestiteSession::new(),
            }
        }

        #[wasm_bindgen(js_name = setFile)]
        pub fn set_file(&mut self, path: &str, content: &str) -> bool {
            self.inner.set_file(path, content)
        }

        #[wasm_bindgen(js_name = removeFile)]
        pub fn remove_file(&mut self, path: &str) -> bool {
            self.inner.remove_file(path)
        }

        #[wasm_bindgen(js_name = listMissingImports)]
        pub fn list_missing_imports(&self, path: &str) -> Result<JsValue, JsValue> {
            let missing = self.inner.list_missing_imports(path);
            serde_wasm_bindgen::to_value(&missing).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        #[wasm_bindgen(js_name = parseEditorDecor)]
        pub fn parse_editor_decor(&self, path: &str) -> Result<JsValue, JsValue> {
            let doc = self.inner.parse_editor_decor(path);
            serde_wasm_bindgen::to_value(&doc).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        #[wasm_bindgen(js_name = evalPreviewWidgets)]
        pub fn eval_preview_widgets(&self, path: &str) -> Result<JsValue, JsValue> {
            let out = self.inner.eval_preview_widgets(path);
            serde_wasm_bindgen::to_value(&out).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        #[wasm_bindgen(js_name = analyzeDoc)]
        pub fn analyze_doc(&self, path: &str) -> Result<JsValue, JsValue> {
            let out = self.inner.analyze_doc(path);
            serde_wasm_bindgen::to_value(&out).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        #[wasm_bindgen]
        pub fn hover(&self, path: &str, utf16_offset: u32) -> Result<JsValue, JsValue> {
            let out = self.inner.hover(path, utf16_offset);
            serde_wasm_bindgen::to_value(&out).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        #[wasm_bindgen]
        pub fn completions(&self, path: &str, utf16_offset: u32) -> Result<JsValue, JsValue> {
            let out = self.inner.completions(path, utf16_offset);
            serde_wasm_bindgen::to_value(&out).map_err(|e| JsValue::from_str(&e.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_widgets_custom_components_and_local_images() {
        let mut session = CelestiteSession::new();
        session.set_file(
            "modules/pele/lib.not",
            "fn diagram(src: String) -> Block;\n",
        );
        session.set_file(
            "notes/arch.md",
            r#"#import "../modules/pele/lib.not" as pele

# 架构

![图示](../assets/arch.png)

#pele.diagram("A -> B")
"#,
        );

        let decor = session.parse_editor_decor("notes/arch.md").expect("decor");
        assert!(!decor.decors.is_empty());

        let widgets = session
            .eval_preview_widgets("notes/arch.md")
            .expect("widgets");
        assert_eq!(widgets.widgets.len(), 2);

        let img_html = widgets.widgets[0].html.as_deref().expect("img html");
        assert!(img_html.contains("celestite-file://workspace/assets/arch.png"));

        let diag_html = widgets.widgets[1].html.as_deref().expect("diagram html");
        assert!(diag_html.contains("<notist-modules-pele-diagram"));
        assert_eq!(widgets.components.len(), 1);
        assert_eq!(
            widgets.components[0].script_candidates,
            vec!["modules/pele/diagram.js", "modules/pele/diagram/index.js"]
        );
    }
}
