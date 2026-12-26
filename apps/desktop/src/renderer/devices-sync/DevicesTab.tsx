// KAI-193 L4: Settings › Devices. It mounts the Devices and sync screen with the app's sync
// store (shared with the title-bar pill), or its own store when Settings is shown alone.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { remoteHost } from "@kairos/domain/host";
import { offHere } from "@kairos/domain/platform-features";
import type { SettingsContext } from "../settings/model.js";
import { SettingCaption, SettingsSection } from "../settings/primitives.js";
import { DevicesSyncScreen } from "./DevicesSyncScreen.js";
import { SyncStore } from "./store.js";

export function DevicesTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const own = useMemo(() => (ctx.sync === undefined ? new SyncStore(ctx.bridge) : null), [ctx.sync, ctx.bridge]);
  useEffect(() => (own === null ? undefined : own.start()), [own]);
  const store = ctx.sync ?? own!;
  const list = useSyncExternalStore((notify) => ctx.model.subscribe(notify), () => ctx.model.current, () => ctx.model.current);
  const names = useMemo(() => new Map(list.projects.map((p) => [p.project_id, p.name] as const)), [list.projects]);
  // KWB-18: nothing on this page works there, so it says why instead of showing switches that do nothing.
  if (offHere("sync") !== null) {
    return (
      <SettingsSection title="Not available on this computer" detail={`Kairos works with the projects on this ${remoteHost()} only.`}>
        {(["sync", "remote_access", "nodes"] as const).map((feature) => <SettingCaption key={feature}>{offHere(feature)}</SettingCaption>)}
      </SettingsSection>
    );
  }
  return (
    <DevicesSyncScreen store={store} projectNames={names} intents={ctx.intents}
      onReloadQueue={() => void ctx.model.load()} reloading={list.phase === "loading"}
      {...(ctx.openRemote !== undefined ? { onOpenPhones: ctx.openRemote } : {})} />
  );
}
