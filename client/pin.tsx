import { useSettings } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable } from "react-native";
import type { Account } from "../shared/quota.ts";
import { displaySettings } from "../shared/settings.ts";
import { canPin, isPinned } from "../shared/view.ts";
import type { Theme } from "./account.tsx";
import { useMessages } from "./messages.ts";

/** Keeps an account first, whichever was used last. Only there when there is a choice. */
export function PinButton({ account, among, theme }: { account: Account; among: readonly Account[]; theme: Theme }) {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  if (settings.status !== "ready") return null;
  const { values, revision, saving } = settings;
  const { subscription } = account;
  const pinned = isPinned(account, values.pinned[subscription]);
  if (!pinned && (among.length < 2 || !canPin(account))) return null;
  const toggle = () =>
    void settings.save({ ...values, pinned: { ...values.pinned, [subscription]: pinned ? null : account.id } }, revision);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(pinned ? "unpin" : "pin")}
      accessibilityState={{ selected: pinned }}
      disabled={saving}
      hitSlop={{ top: 12, bottom: 12, left: 12, right: 4 }}
      onPress={toggle}
    >
      <Icon name={pinned ? "PinOff" : "Pin"} size={16} color={pinned ? theme.colors.foreground : theme.colors.foregroundMuted} />
    </Pressable>
  );
}
