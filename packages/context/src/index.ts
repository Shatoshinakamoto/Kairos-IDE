export const packageName = "@kairos/context";

export { isSameFile, leavesRoot, openNoFollow } from "./open-no-follow.js";
export { watchFolder, type WatchFolderDeps } from "./watch-folder.js";
export * from "./placement/types.js";
export * from "./placement/rules.js";
export * from "./placement/pipeline.js";
export * from "./placement/classify.js";

export * from "./capture/index.js";
export * from "./selection/index.js";
export * from "./selection/hierarchical.js";
export * from "./scopes/storage.js";

export * from "./files/index.js";
