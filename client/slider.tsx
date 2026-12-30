import { useEffect, useRef, useState } from "react";
import { View, type AccessibilityActionEvent, type GestureResponderEvent, type ViewProps } from "react-native";
import type { Theme } from "./account.tsx";

/** As thin as the bars that show the quota, because Paseo's own thick slider would outweigh them here. */
const TRACK = 6;
const THUMB = 20;
const EDGE = THUMB / 2;
/** Tall enough for a finger. */
const BAND = 36;
/** Movement that makes a touch a drag. Before that it can still become a scroll. */
const DRAG_FROM = 6;
/** Keys can repeat, so only the last value is saved. */
const KEY_SETTLE_MS = 500;

const KEY_STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowDown: -1,
  ArrowRight: 1,
  ArrowUp: 1,
  PageDown: -10,
  PageUp: 10,
  Home: -Infinity,
  End: Infinity,
};

/** The value at `x` on a slider that is `width` wide. */
export function valueAt(x: number, width: number, min: number, max: number): number {
  const share = (x - EDGE) / Math.max(1, width - 2 * EDGE);
  return Math.round(min + Math.min(1, Math.max(0, share)) * (max - min));
}

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  label: string;
  /** The value in words, for screen readers. */
  text: string;
  /** While dragging. Null when the drag was given up. */
  onPreview(value: number | null): void;
  /** On release. */
  onCommit(value: number): void;
  disabled: boolean;
  theme: Theme;
}

export function Slider({ value, min, max, label, text, onPreview, onCommit, disabled, theme }: SliderProps) {
  const [width, setWidth] = useState(0);
  const [focused, setFocused] = useState(false);
  const drag = useRef<{ from: number; pageX: number; moving: boolean; value: number } | null>(null);
  const typed = useRef<{ value: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;

  const saveTyped = () => {
    if (!typed.current) return;
    clearTimeout(typed.current.timer);
    const { value } = typed.current;
    typed.current = null;
    commit.current(value);
  };
  // Leaving the screen right after a key still saves it.
  useEffect(() => saveTyped, []);

  const step = (by: number) => {
    if (disabled) return;
    const next = Math.min(max, Math.max(min, (typed.current?.value ?? value) + by));
    clearTimeout(typed.current?.timer);
    typed.current = { value: next, timer: setTimeout(saveTyped, KEY_SETTLE_MS) };
    onPreview(next);
  };

  const follow = ({ nativeEvent }: GestureResponderEvent) => {
    const current = drag.current;
    if (!current) return;
    const moved = nativeEvent.pageX - current.pageX;
    if (!current.moving && Math.abs(moved) < DRAG_FROM) return;
    current.moving = true;
    const next = valueAt(current.from + moved, width, min, max);
    if (next === current.value) return;
    current.value = next;
    onPreview(next);
  };

  const web = {
    onKeyDown: (event: { key: string; preventDefault(): void }) => {
      const by = KEY_STEPS[event.key];
      if (by === undefined) return;
      event.preventDefault();
      setFocused(true);
      step(by);
    },
  } as ViewProps;
  const share = (value - min) / (max - min);
  const { accent, border, surface0 } = theme.colors;
  return (
    <View
      {...web}
      focusable={!disabled}
      onFocus={({ target }) => {
        // On the web, a press also focuses, and needs no ring.
        const element = target as unknown as { matches?(selector: string): boolean };
        setFocused(element.matches?.(":focus-visible") ?? true);
      }}
      onBlur={() => {
        setFocused(false);
        saveTyped();
      }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={text}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={({ nativeEvent }: AccessibilityActionEvent) => step(nativeEvent.actionName === "increment" ? 1 : -1)}
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      onStartShouldSetResponder={() => !disabled}
      onResponderGrant={({ nativeEvent }) => {
        clearTimeout(typed.current?.timer);
        typed.current = null;
        drag.current = { from: nativeEvent.locationX, pageX: nativeEvent.pageX, moving: false, value };
      }}
      onResponderMove={follow}
      onResponderRelease={() => {
        const current = drag.current;
        drag.current = null;
        if (!current) return;
        // A tap picks the place it lands on.
        onCommit(current.moving ? current.value : valueAt(current.from, width, min, max));
      }}
      // A list may take the touch for scrolling, until it is clearly a drag.
      onResponderTerminationRequest={() => !drag.current?.moving}
      onResponderTerminate={() => {
        drag.current = null;
        onPreview(null);
      }}
      style={[
        { height: BAND, justifyContent: "center", opacity: disabled ? 0.5 : 1 },
        { touchAction: "pan-y", userSelect: "none", cursor: disabled ? "auto" : "pointer", outlineStyle: "none" } as object,
      ]}
    >
      <View pointerEvents="none" style={{ height: TRACK, borderRadius: TRACK / 2, backgroundColor: border }}>
        <View style={{ position: "absolute", left: 0, right: THUMB, top: 0, bottom: 0 }}>
          <View style={{ height: TRACK, width: `${share * 100}%` }}>
            <View style={{ position: "absolute", left: 0, right: -EDGE, top: 0, bottom: 0, borderRadius: TRACK / 2, backgroundColor: accent }} />
            <View
              style={{
                position: "absolute",
                right: -THUMB,
                top: (TRACK - THUMB) / 2,
                width: THUMB,
                height: THUMB,
                borderRadius: THUMB / 2,
                backgroundColor: "#fff",
                boxShadow: focused ? `0 0 0 2px ${surface0}, 0 0 0 4px ${accent}` : "0 0 0 1px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.25)",
              }}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
