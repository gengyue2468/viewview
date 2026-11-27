import { pluginRegistry } from "./registry";
import { bilibiliPlugin, wechatPlugin } from "./built-in";

pluginRegistry.register(wechatPlugin);
pluginRegistry.register(bilibiliPlugin);

export { pluginRegistry } from "./registry";
export type { BrowserProfile, UAPlugin } from "./registry";
export { BROWSER_PROFILES, UA_PRESETS } from "./presets";
