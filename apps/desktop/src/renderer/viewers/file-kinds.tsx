// KAI-122 lane H: the built-in file kinds (view-registry.ts), registered when this module loads.
// workbench/panels.ts imports it, so routing knows every kind before the first file opens.
//
// To add a kind: import it and add it to FILE_KINDS (lane I: LaTeX). Define view Components as
// function declarations: this module sits in an import cycle (panels.ts -> here -> MarkdownView ->
// links.ts -> panels.ts), and only hoisted functions are safe to reference while it evaluates.
import { offHere } from "@kairos/domain/platform-features";
import { HtmlView } from "./HtmlView.js";
import { ImageInfoView, ImageView } from "./ImageView.js";
import { LATEX_KIND } from "./latex-kind.js";
import { MarkdownRenderedView, MarkdownSourceView } from "./markdown-body.js";
import { PdfInfoView, PdfView } from "./PdfView.js";
import { SourceView } from "./SourceView.js";
import { registerFileKind, type FileKind } from "./view-registry.js";

export const MARKDOWN_KIND: FileKind = {
  id: "markdown", label: "Markdown", extensions: ["md", "markdown", "mdown"],
  views: [{ id: "rendered", label: "Rendered", Component: MarkdownRenderedView }, { id: "source", label: "Source", Component: MarkdownSourceView }],
};

export const HTML_KIND: FileKind = {
  id: "html", label: "HTML", extensions: ["html", "htm"],
  views: [{ id: "rendered", label: "Rendered", Component: HtmlView, off: () => offHere("html_preview") }, { id: "source", label: "Source", Component: SourceView }],
};

export const IMAGE_KIND: FileKind = {
  id: "image", label: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"],
  views: [{ id: "image", label: "Image", Component: ImageView }, { id: "info", label: "Info", Component: ImageInfoView }],
};

export const PDF_KIND: FileKind = {
  id: "pdf", label: "PDF", extensions: ["pdf"],
  views: [{ id: "pdf", label: "PDF", Component: PdfView }, { id: "info", label: "Info", Component: PdfInfoView }],
};

export const FILE_KINDS: readonly FileKind[] = [MARKDOWN_KIND, HTML_KIND, IMAGE_KIND, PDF_KIND, LATEX_KIND];

for (const kind of FILE_KINDS) registerFileKind(kind);
