// The PWA shell: pairing, then Home, an agent, or device settings, with the
// connection banner over all of them and the revoked screen when the Mac
// removes this device.
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRemoteBridge, type RemoteBridge } from "../bridge.js";
import { acknowledge } from "../attention.js";
import type { OpenConnection } from "../connect.js";
import { RemoteControl } from "../control.js";
import type { DeviceStore, StoredDevice } from "../device-store.js";
import type { GatewayClient } from "../gateway.js";
import { HomeModel } from "../model.js";
import { appPairLink } from "../deep-link.js";
import { pairDevice } from "../pairing.js";
import { AgentScreen } from "./AgentView.js";
import { ConnectionBanner } from "./Banner.js";
import { useLink } from "./common.js";
import { HomeView, useHome } from "./Home.js";
import { PairScreen } from "./PairScreen.js";
import { InstallHint, RevokedScreen, SettingsScreen, shouldShowInstallHint } from "./Screens.js";
import { SourceNote } from "./SourceNote.js";

export type AppDeps = {
  store: DeviceStore;
  gateway: GatewayClient;
  open: OpenConnection;
  initialCode: string | null;
  defaultLabel: string;
  userAgent: string;
  standalone: boolean;
  installHintDismissed: boolean;
  dismissInstallHint: () => void;
  /** Called with a function that skips the backoff (window online, page visible). */
  onWake?: (wake: () => void) => () => void;
};

type Stage = { stage: "loading" } | { stage: "pair"; revoked: boolean } | { stage: "app"; device: StoredDevice } | { stage: "revoked" };
type Route = { view: "home" } | { view: "agent"; agentId: string } | { view: "settings" };

export function App(props: { deps: AppDeps }) {
  const { deps } = props;
  const [stage, setStage] = useState<Stage>({ stage: "loading" });

  useEffect(() => {
    let live = true;
    void deps.store.load().then((device) => {
      if (!live) return;
      setStage(device !== null && deps.initialCode === null ? { stage: "app", device } : { stage: "pair", revoked: false });
    }, () => { if (live) setStage({ stage: "pair", revoked: false }); });
    return () => { live = false; };
  }, [deps]);

  if (stage.stage === "loading") return <main className="screen"><p className="placeholder dim">Opening Kairos…</p></main>;
  if (stage.stage === "revoked") return <RevokedScreen onPairAgain={() => setStage({ stage: "pair", revoked: true })} />;
  if (stage.stage === "pair") {
    return (
      <PairScreen
        initialCode={deps.initialCode}
        defaultLabel={deps.defaultLabel}
        alreadyPaired={false}
        appLink={deps.initialCode === null ? null : appPairLink(deps.gateway.origin, deps.initialCode)}
        pair={(code, label) => pairDevice(deps.gateway, deps.store, code, label)}
        onPaired={(result) => setStage({ stage: "app", device: result.device })}
      />
    );
  }
  return <Paired deps={deps} device={stage.device} onRevoked={() => setStage({ stage: "revoked" })} onForgotten={() => setStage({ stage: "pair", revoked: false })} />;
}

function Paired(props: { deps: AppDeps; device: StoredDevice; onRevoked: () => void; onForgotten: () => void }) {
  const { deps } = props;
  const [route, setRoute] = useState<Route>({ view: "home" });
  const [hintDismissed, setHintDismissed] = useState(deps.installHintDismissed);
  const onRevoked = props.onRevoked;
  const session = useMemo(() => {
    const control = new RemoteControl(deps.open, {
      onRevoked: () => { void deps.store.clear().finally(onRevoked); },
    });
    const bridge: RemoteBridge = createRemoteBridge(control, deps.open);
    const model = new HomeModel(bridge);
    return { control, bridge, model };
  }, [deps, onRevoked]);

  useEffect(() => {
    session.control.start();
    void session.model.load();
    const unwake = deps.onWake?.(() => session.control.retryNow());
    return () => { unwake?.(); session.model.dispose(); session.control.stop(); };
  }, [session, deps]);

  const link = useLink(session.control);
  const home = useHome(session.model);
  // While reconnecting, keep the last known access; before the first
  // whoami, show the least: controls appear, never vanish.
  const whoami = link.state === "online" ? link.whoami : session.control.lastWhoami;
  const access = whoami?.access ?? "observe";
  const generation = link.state === "online" ? link.generation : null;

  const forget = useCallback(async () => {
    session.control.stop();
    await deps.store.clear();
    props.onForgotten();
  }, [session, deps, props]);

  const found = route.view === "agent" ? session.model.findAgent(route.agentId) : null;

  return (
    <div className="app">
      <ConnectionBanner link={link} onRetry={() => session.control.retryNow()} />
      {route.view === "home" ? (
        <main className="screen home-screen">
          <header className="bar">
            <div className="bar-title"><img src="./icons/icon.svg" alt="" width={22} height={22} /> <span className="title">Kairos</span></div>
            <button className="icon-button" onClick={() => setRoute({ view: "settings" })} aria-label="This device">⋯</button>
          </header>
          {shouldShowInstallHint(deps.userAgent, deps.standalone, hintDismissed) ? <InstallHint onDismiss={() => { setHintDismissed(true); deps.dismissInstallHint(); }} /> : null}
          <HomeView state={home} access={access} onOpenAgent={(agentId) => setRoute({ view: "agent", agentId })}
            onDismiss={(record) => acknowledge((type, body) => session.bridge.ksp.call(type, body), record)} onRetry={() => void session.model.load()} />
          <SourceNote />
        </main>
      ) : route.view === "agent" ? (
        <AgentScreen bridge={session.bridge} agent={found?.agent ?? null} task={found?.task ?? null} access={access} linkGeneration={generation} onBack={() => setRoute({ view: "home" })} />
      ) : (
        <SettingsScreen whoami={whoami} label={props.device.label} pairedAt={props.device.paired_at} origin={deps.gateway.origin} onBack={() => setRoute({ view: "home" })} onForget={forget} />
      )}
    </div>
  );
}
