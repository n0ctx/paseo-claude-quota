import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./client/messages.ts";
import { createQuotaRows } from "./client/quota.tsx";
import { watchReadings } from "./client/readings.ts";
import { SettingsScreen } from "./client/settings.tsx";

const SETTINGS_ID = "display";

export default function contribute(client: PluginClientContext) {
  const title = messages.message("title");
  const openSettings = () => client.openSettings(SETTINGS_ID);
  client.addSettingsScreen({ id: SETTINGS_ID, title, icon: "SlidersHorizontal", Component: SettingsScreen });
  client.addSidebarHeaderItem({ id: "quota", title, Component: createQuotaRows(openSettings) });
  client.addCommandCenterItem({
    id: "settings",
    title: messages.message("openSettings"),
    icon: "SlidersHorizontal",
    context: "global",
    onSelect: openSettings,
  });
  client.onNotificationOpen((context) => context.openSettings(SETTINGS_ID));
  return watchReadings(client);
}
