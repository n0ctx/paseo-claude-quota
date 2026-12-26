import { useSettings } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable } from "react-native";
import type { Account } from "../shared/quota.ts";
import { displaySettings } from "../shared/settings.ts";
import { canPin, type Section } from "../shared/view.ts";
import type { Theme } from "./account.tsx";
import { useMessages } from "./messages.ts";

/** Keeps an account first, whichever was used last. Only there when there is a choice. */
export function PinButton({ account, section, theme }: { account: Account; section: Section; theme: Theme }) {
  const { t } = useMessages();
  const settings = useSettings(displaySettings);
  if (settings.status !== "ready") return null;
  const { values, revision, saving } = settings;
  const { subscription } = account;
  const pinned = section.pinned === account.id;
  if (!pinned && (section.accounts.length < 2 || !canPin(account))) return null;
  const pin = pinned ? null : { id: account.id, userKey: account.userKey };
  const toggle = () => void settings.save({ ...values, pinned: { ...values.pinned, [subscription]: pin } }, revision);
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
