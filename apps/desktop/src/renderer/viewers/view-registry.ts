// KAI-122 lane H: the file-view registry (M18). One entry per kind of file: the extensions it
// claims and its views, in switch order. The document panel (DocumentPanel.tsx) reads the file's
// head with file.read, draws the views as one segmented switch in its header, and renders the
// chosen view's Component; panels.ts routes every path a kind claims to that panel, and every
// other file to the M17 editor.
//
// Adding a kind (lane I's LaTeX, for one): define a FileKind in your own module and add it to
// FILE_KINDS in file-kinds.tsx (one import, one entry). A later kind that claims an extension
// takes it over; nothing else needs to change.
import type { ComponentType } from "react";
import type { KairosBridge } from "../bridge.js";
import type { FileRead } from "../api/files.js";
import type { FileRoot } from "../workbench/intents.js";

export type FileViewProps = {
  bridge: KairosBridge;
  root: FileRoot;
  path: string;
  /** The head read (file.read): text for text files, and for every file its disk_revision and size. */
  read: FileRead;
  /** False while the panel is hidden; a view may pause work. */
  visible: boolean;
  /** Opens a path relative to the same root in the file column (Markdown links). */
  onOpenDocument?: (path: string) => void;
};

export type FileView = {
  id: string; label: string; Component: ComponentType<FileViewProps>;
  /** KWB-18: why this view is off on the computer the services run on, or null; the switch then leaves it out. */
  off?: () => string | null;
};

export type FileKind = {
  id: string;
  /** Shown in Info and tooltips: "PNG image", "PDF". */
  label: string;
  /** Lowercase, without the dot. */
  extensions: readonly string[];
  /** At least one; the first is the default unless `defaultView` names another. */
  views: readonly FileView[];
  defaultView?: string;
};

const byExtension = new Map<string, FileKind>();

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Registers (or replaces) a kind for each of its extensions. */
export function registerFileKind(kind: FileKind): void {
  if (kind.views.length === 0) throw new Error(`file kind ${kind.id} has no views`);
  for (const ext of kind.extensions) byExtension.set(ext.toLowerCase(), kind);
}

/** Test seam: forgets every registration. */
export function clearFileKinds(): void {
  byExtension.clear();
}

export function fileKindFor(path: string): FileKind | null {
  return byExtension.get(extensionOf(path)) ?? null;
}

/** True when a registered kind views this path (the document panel); else the editor opens it. */
export function isViewerPath(path: string): boolean {
  return fileKindFor(path) !== null;
}

/** The views of a kind that work on the computer the services run on. Every kind with a view that can be off also has Source. */
export const shownViews = (kind: FileKind): readonly FileView[] => kind.views.filter((v) => (v.off?.() ?? null) === null);

/** The sentence for the first view that is off there, or null when all of them work. */
export const viewsOff = (kind: FileKind): string | null => kind.views.map((v) => v.off?.() ?? null).find((why) => why !== null) ?? null;

/** The view to show: the remembered one if this kind still has it, else the kind's default. */
export function chooseView(kind: FileKind, remembered: string | null | undefined): FileView {
  const views = shownViews(kind);
  const found = remembered == null ? undefined : views.find((v) => v.id === remembered);
  return found ?? views.find((v) => v.id === kind.defaultView) ?? views[0] ?? kind.views[0]!;
}
