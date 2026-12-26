// KAI-122 lane I: the LaTeX file kind for Review's file column (criterion 11). Views, in switch
// order: PDF (default; compiled by Tectonic in kairosd, file.compile_latex) | Source | Log.
// - A compile failure switches to Log the first time it is seen (when the panel offers
//   `selectView`), and the PDF view itself lists the errors, so the pane is never blank.
// - A missing Tectonic says so plainly; a kairosd or relay that predates file.compile_latex shows
//   lane H's quiet "needs the updated Kairos service" note in PDF and Log, and Source still works
//   (it reads the file with file.read).
// - Recompile forces a run (an \input file changed, or the user just wants to be sure).
// View Components are function declarations: file-kinds.tsx sits in an import cycle and only
// hoisted functions are safe to reference while it evaluates (see that file's header).
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { KairosBridge } from "../bridge.js";
import { offHere } from "@kairos/domain/platform-features";
import { compileLatex } from "../api/latex.js";
import type { FileRoot } from "../workbench/intents.js";
import { describeResult, LatexCompiles, plural, errorTarget, type LatexShown, type LatexState } from "./latex-model.js";
import { PdfCanvas, type PdfSource } from "./PdfView.js";
import { isMissingService, ServiceNote } from "./service-note.js";
import { SourceView } from "./SourceView.js";
import type { FileKind, FileViewProps } from "./view-registry.js";

/** Optional: the panel lets a view pick another view (lane H's DocumentPanel `selectView`). */
type LatexViewProps = FileViewProps & { selectView?: (id: string) => void };

const stores = new WeakMap<KairosBridge, LatexCompiles>();
export function latexStore(bridge: KairosBridge): LatexCompiles {
  let store = stores.get(bridge);
  if (store === undefined) {
    store = new LatexCompiles((root, path, force) => compileLatex(bridge, root, path, { force }), isMissingService);
    stores.set(bridge, store);
  }
  return store;
}

const NONE: () => void = () => {};

/** The shared compile for this file revision, and Recompile. */
export function useLatexCompile(bridge: KairosBridge, root: FileRoot, path: string, revision: string): { state: LatexState; recompile: () => void } {
  const store = latexStore(bridge);
  const key = store.ensure(root, path, revision);
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener) ?? NONE, [store, key]);
  const read = useCallback(() => store.get(key) ?? ({ phase: "compiling", previous: null } as LatexState), [store, key]);
  const state = useSyncExternalStore(subscribe, read, read);
  const recompile = useCallback(() => store.recompile(root, path, revision), [store, root, path, revision]);
  return { state, recompile };
}

function LatexBar(props: { state: LatexState; recompile: () => void }) {
  const { state } = props;
  const busy = state.phase === "compiling";
  const result = state.phase === "ready" ? state.result : state.phase === "compiling" ? state.previous : null;
  const line = busy ? "Compiling with Tectonic…" : result !== null ? describeResult(result) : "";
  const tone = !busy && result !== null && result.status !== "compiled" ? " bad" : "";
  return (
    <div className="viewer-media-bar viewer-latex-bar">
      <button type="button" onClick={props.recompile} disabled={busy} title="Compile the document again, even when nothing changed">{busy ? "Compiling…" : "Recompile"}</button>
      <span className={`viewer-latex-status muted${tone}`} role="status">{line}</span>
    </div>
  );
}

function LatexErrors(props: { result: LatexShown; onOpenDocument?: ((path: string) => void) | undefined }) {
  const { result } = props;
  if (result.errors.length === 0) return null;
  return (
    <ul className="viewer-latex-errors" aria-label="LaTeX errors">
      {result.errors.map((error, index) => {
        const target = errorTarget(result.main_path, error.file);
        const where = error.file === null ? null : `${error.file}${error.line === null ? "" : `:${error.line}`}`;
        return (
          <li key={index}>
            {where === null ? null : target !== null && props.onOpenDocument !== undefined
              ? <button type="button" className="viewer-latex-where" onClick={() => props.onOpenDocument!(target)} title={`Open ${target}`}>{where}</button>
              : <span className="viewer-latex-where">{where}</span>}
            <span className="viewer-latex-message">{error.message}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Not compiled for a reason that is not an error in the document: say it plainly. */
function Unavailable(props: { result: LatexShown }) {
  return (
    <div className="pane-empty viewer-latex-unavailable">
      <div>
        <p>{props.result.message ?? "LaTeX could not be compiled."}</p>
        {props.result.reason === "tectonic_missing" || props.result.reason === "not_main" ? <p className="muted">The Source view still shows the file.</p> : null}
      </div>
    </div>
  );
}

function Failure(props: { result: LatexShown; onOpenDocument?: ((path: string) => void) | undefined; selectView?: ((id: string) => void) | undefined }) {
  return (
    <div className="viewer-latex-failure">
      <div className="viewer-doc-notice bad">{props.result.message ?? "LaTeX produced no PDF."}{props.selectView !== undefined ? <> <button type="button" className="link" onClick={() => props.selectView!("log")}>Show the log</button></> : null}</div>
      <LatexErrors result={props.result} onOpenDocument={props.onOpenDocument} />
      {props.result.errors.length === 0 || props.selectView === undefined ? <pre className="viewer-doc-source viewer-latex-log">{props.result.log || "Tectonic printed nothing."}</pre> : null}
    </div>
  );
}

/** The compiled PDF as a PdfSource: the bytes stay in the store; the key is the PDF's sha256. */
function usePdfSource(store: LatexCompiles, pdfKey: string | null): PdfSource | null {
  return useMemo(() => pdfKey === null ? null : {
    key: pdfKey,
    load: () => {
      const bytes = store.pdfBytes(pdfKey);
      return bytes === undefined ? Promise.reject(new Error("the compiled PDF is no longer held; press Recompile")) : Promise.resolve(bytes);
    },
  }, [store, pdfKey]);
}

export function LatexPdfView(props: LatexViewProps) {
  const { state, recompile } = useLatexCompile(props.bridge, props.root, props.path, props.read.disk_revision);
  const store = latexStore(props.bridge);
  const failed = state.phase === "ready" && state.result.status === "failed" ? state.result : null;
  const selectView = props.selectView;
  useEffect(() => {
    if (failed !== null && selectView !== undefined && store.claimLogSwitch(failed)) selectView("log");
  }, [failed, selectView, store]);
  const shown = state.phase === "ready" ? state.result : state.phase === "compiling" ? state.previous : null;
  const source = usePdfSource(store, shown?.pdf_key ?? null);
  if (state.phase === "service") return <ServiceNote what="The LaTeX PDF view" />;
  return (
    <div className="viewer-media viewer-latex">
      <LatexBar state={state} recompile={recompile} />
      {state.phase === "error" ? (
        <div className="pane-empty"><div><p>Could not compile {props.path}</p><p className="muted">{state.message}</p><button type="button" onClick={recompile}>Retry</button></div></div>
      ) : shown === null ? (
        <div className="pane-empty">Compiling {props.path} with Tectonic…</div>
      ) : shown.status === "unavailable" ? (
        <Unavailable result={shown} />
      ) : shown.status === "failed" || source === null ? (
        <Failure result={shown} onOpenDocument={props.onOpenDocument} selectView={selectView} />
      ) : (
        <PdfCanvas source={source} />
      )}
    </div>
  );
}

export function LatexLogView(props: LatexViewProps) {
  const { state, recompile } = useLatexCompile(props.bridge, props.root, props.path, props.read.disk_revision);
  if (state.phase === "service") return <ServiceNote what="The LaTeX log" />;
  const shown = state.phase === "ready" ? state.result : state.phase === "compiling" ? state.previous : null;
  return (
    <div className="viewer-media viewer-latex">
      <LatexBar state={state} recompile={recompile} />
      <div className="viewer-latex-log-scroll">
        {state.phase === "error" ? <div className="viewer-doc-notice bad">Could not compile {props.path}: {state.message}</div> : null}
        {shown === null ? (state.phase === "error" ? null : <div className="pane-empty">Compiling {props.path} with Tectonic…</div>) : (
          <>
            {shown.status !== "compiled" && shown.message !== null ? <div className="viewer-doc-notice bad">{shown.message}</div> : null}
            <LatexErrors result={shown} onOpenDocument={props.onOpenDocument} />
            {shown.log_truncated ? <div className="viewer-doc-notice">The start of the log was cut; this is its end.</div> : null}
            <pre className="viewer-doc-source viewer-latex-log" aria-label="Tectonic output">{shown.log || (shown.status === "compiled" ? "Tectonic printed nothing." : "No log.")}</pre>
          </>
        )}
      </div>
    </div>
  );
}

export function LatexSourceView(props: FileViewProps) {
  return <SourceView {...props} />;
}

export const LATEX_KIND: FileKind = {
  id: "latex",
  label: "LaTeX",
  extensions: ["tex"],
  views: [
    { id: "pdf", label: "PDF", Component: LatexPdfView, off: () => offHere("latex") },
    { id: "source", label: "Source", Component: LatexSourceView },
    { id: "log", label: "Log", Component: LatexLogView, off: () => offHere("latex") },
  ],
  defaultView: "pdf",
};

/** For tests: how many errors a result reports, as the bar says it. */
export const errorCount = (result: LatexShown): string => plural(result.errors.length, "error");
