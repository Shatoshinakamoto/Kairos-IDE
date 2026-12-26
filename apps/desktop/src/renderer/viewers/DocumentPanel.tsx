// M18 document panel (KAI-091 Lane 4): one file, shown through its kind's views, re-read when
// file.stat reports a new disk revision while the panel is visible. Authored files stay ordinary
// files: editing goes to the M17 editor through the Edit button; this viewer never writes.
//
// KAI-122 lane H: the views come from the file-view registry (view-registry.ts, kinds in
// file-kinds.tsx): Markdown and HTML Rendered | Source, images Image | Info, PDF PDF | Info, and
// whatever a later kind registers (lane I: LaTeX). The header's segmented switch lists the kind's
// views; the panel's head read (file.read) gives every view the text, size, and disk revision.
import { useCallback, useEffect, useRef, useState } from "react";
import { useBridge } from "../bridge.js";
import { readFile, statFiles } from "../api/files.js";
import { useWorkbenchIntents, type FileRoot } from "../workbench/intents.js";
import { DocumentModel, type DocumentState } from "./document-model.js";
import { DevelopmentReviewBar } from "../development/viewer-bar.js"; // KAI-110 lane 4
import { DataFullNotice, dataRoot } from "./DataFullNotice.js"; // KAI-240
import { rootLabel } from "./root-label.js";
import { chooseView, fileKindFor, shownViews, viewsOff, type FileKind } from "./view-registry.js";
import { MARKDOWN_KIND } from "./file-kinds.js";

export { rootLabel } from "./root-label.js";
export { DocumentBody, RENDER_LIMIT_CHARS } from "./markdown-body.js";

export type DocumentPanelProps = { root: FileRoot; path: string; visible: boolean };

/** The kind a path views as; an unregistered path (a restored layout from an older build) reads as Markdown did. */
export function documentKind(path: string): FileKind {
  return fileKindFor(path) ?? MARKDOWN_KIND;
}

export function DocumentPanel(props: DocumentPanelProps) {
  const { root, path, visible } = props;
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const kind = documentKind(path);
  const [state, setState] = useState<DocumentState>({ phase: "loading" });
  const [viewId, setViewId] = useState<string | null>(null);
  const view = chooseView(kind, viewId);
  const views = shownViews(kind);
  const off = viewsOff(kind); // KWB-18
  const model = useRef<DocumentModel | null>(null);

  useEffect(() => {
    const m = new DocumentModel({
      read: () => readFile(bridge, root, path),
      stat: async () => (await statFiles(bridge, root, [path]))[0],
      onState: setState,
    });
    model.current = m;
    m.load();
    return () => { m.dispose(); model.current = null; };
  }, [bridge, root, path]);
  const load = useCallback(() => model.current?.load(), []);
  const deleted = state.phase === "ready" && state.deleted;

  // Poll only while the panel is shown and the window is not hidden.
  useEffect(() => {
    const m = model.current;
    if (m === null) return;
    const update = () => m.setVisible(visible && (typeof document === "undefined" || document.visibilityState !== "hidden"));
    update();
    if (typeof document === "undefined") return;
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [visible, root, path, bridge]);

  const openRelative = useCallback((target: string) => intents.openDocument(root, target), [intents, root]);
  const edit = () => (intents.openEditor ?? intents.openDocument)(root, path);
  const View = view.Component;
  const data = dataRoot(root, path);

  return (
    <div className="viewer-doc-panel" data-kind={kind.id} data-view={view.id}>
      <div className="viewer-doc-toolbar">
        <span className="viewer-doc-path" title={`${rootLabel(root)}: ${path}`}><span className="muted">{rootLabel(root)}{root.kind === "dropped" ? ":" : " /"}</span> {path}</span>
        <span className="spacer" />
        {views.length > 1 ? (
          <span className="wb-segmented" role="group" aria-label={`${kind.label} view`}>
            {views.map((v) => <button key={v.id} type="button" aria-pressed={v.id === view.id} onClick={() => setViewId(v.id)}>{v.label}</button>)}
          </span>
        ) : null}
        {root.kind === "project" ? <DevelopmentReviewBar projectId={root.project_id} path={path} text={state.phase === "ready" ? state.read.text : null} /> : null}
        {state.phase === "ready" && state.read.tier === "binary" ? null : <button type="button" onClick={edit}>Edit</button>}
      </div>
      {data !== null ? <DataFullNotice bridge={bridge} root={data} visible={visible} refresh={state.phase === "ready" ? state.read.disk_revision : ""} /> : null}
      {off !== null ? <div className="viewer-doc-notice" role="note">{off}</div> : null}
      {deleted ? <div className="viewer-doc-notice bad">This file was deleted on disk. The last read is still shown.</div> : null}
      <div className="viewer-doc-scroll">
        {state.phase === "loading" ? <div className="pane-empty">Loading {path}…</div> : null}
        {state.phase === "missing" ? (
          <div className="pane-empty"><div><p>{path} does not exist yet</p><p className="muted">It opens here as soon as it is written.</p></div></div>
        ) : null}
        {state.phase === "error" ? (
          <div className="pane-empty">
            <div>
              <p>Could not read {path}</p>
              <p className="muted">{state.message}</p>
              <button type="button" onClick={load}>Retry</button>
            </div>
          </div>
        ) : null}
        {state.phase === "ready" ? (
          <View bridge={bridge} root={root} path={path} read={state.read} visible={visible} onOpenDocument={openRelative} />
        ) : null}
      </div>
    </div>
  );
}
