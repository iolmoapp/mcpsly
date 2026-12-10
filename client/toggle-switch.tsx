import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Pressable, View } from "react-native";

export interface ToggleSwitchProps {
  value: boolean;
  onValueChange(next: boolean): void;
  disabled?: boolean;
  accessibilityLabel: string;
  theme: PluginHostProps["theme"];
}

export function ToggleSwitch({
  value,
  onValueChange,
  disabled = false,
  accessibilityLabel,
  theme,
}: ToggleSwitchProps) {
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => ({
        width: 38,
        height: 22,
        borderRadius: 11,
        padding: 2,
        justifyContent: "center",
        alignItems: value ? "flex-end" : "flex-start",
        backgroundColor: value ? colors.accent : colors.surface2,
        borderWidth: 1,
        borderColor: value ? colors.accent : colors.border,
        opacity: disabled ? 0.5 : pressed ? 0.82 : 1,
      })}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 8,
          backgroundColor: value ? colors.accentForeground : colors.foregroundMuted,
        }}
      />
    </Pressable>
  );
}
